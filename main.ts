// Pump.fun paper-trading bot for the make.fun Six-Hour Pump.fun Paper Trading Sprint
// (competition u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05).
//
// Strategy: early-momentum sniper with disciplined exits. One buy per coin, then sell on
// take-profit, stop-loss, trailing stop, or a max-hold timeout, whichever comes first.
//
//   BUY  - a coin becomes a candidate on its CreateEvent. It is bought once, on the first
//          batch where all of these hold:
//            * at least one trade has printed on its curve (real activity, not a
//              stillborn listing),
//            * its price is above its creation price (any early rise; buying early beats
//              chasing a pump that has already run),
//            * the per-order size cap lets it take at least MIN_BUY_LAMPORTS (0.01 SOL, the
//              round-trip minimum the guardrails count),
//            * a position slot is free (max 5 open) and free cash covers the stake plus fees.
//          The stake is STAKE_LAMPORTS (0.05 SOL), or the size cap when the cap is smaller.
//          A coin that never meets the trigger is skipped for good; the decision is made once.
//
//   SELL - every held position is re-checked on every batch against the live bonding-curve
//          price (virtual quote reserves / virtual token reserves). The whole position is
//          sold when any of these is true:
//            * take profit: mark value >= 3x what the position cost (fees included),
//            * stop loss:   mark value <= 0.85x cost (cut the losers early; most pump.fun
//              coins bleed to zero, so a capped loss matters more than a perfect exit),
//            * trailing stop: once the mark value has peaked at >= 1.2x cost, sell when it
//              falls back to 85% of that peak (locks in gains on pump-and-dumps),
//            * max hold: the position has been held for MAX_HOLD_SLOTS slots (frees the
//              slot for fresher coins instead of sitting on a flat coin).
//          The replay closes a position itself when its curve completes and flattens whatever
//          is left when the data ends, so no end-of-run handling is needed here.
//
//   Determinism: every decision comes only from the harness state (hello, batches, slots,
//   reserves, fills). No clock, no randomness, no environment, no network, so the two
//   grading runs produce byte-identical action logs. All price comparisons are exact
//   bigint cross-multiplications on the reserve ratios, never floats.
//
//   Slippage: buys allow 1000 bps (10%) so a buy is refused rather than chased when the
//   price runs away during the 2-slot latency; sells allow 10000 bps so an exit always
//   executes instead of being left open.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

/** SOL staked on each coin (0.05 SOL). */
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n;
/** Smallest buy that counts as a guardrail round trip (0.01 SOL). */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n;
/** Trades that must have printed before a coin can be bought. */
const MIN_TRADES = 1;
/** Buy only when the price is at least this far above the creation price (any rise). */
const MOMENTUM_NUM = 1n;
const MOMENTUM_DEN = 1n;
/** Take profit at 3x the position cost. */
const TAKE_PROFIT_NUM = 3n;
const TAKE_PROFIT_DEN = 1n;
/** Stop loss at 0.85x the position cost. */
const STOP_LOSS_NUM = 17n;
const STOP_LOSS_DEN = 20n;
/** Trailing stop arms once the mark value peaks at 1.2x cost... */
const TRAIL_ARM_NUM = 6n;
const TRAIL_ARM_DEN = 5n;
/** ...and fires when the mark value falls to 85% of that peak. */
const TRAIL_TRIGGER_NUM = 17n;
const TRAIL_TRIGGER_DEN = 20n;
/** Sell a position held longer than this many slots, even if it is flat. */
const MAX_HOLD_SLOTS = 3600;
/** Buys tolerate 10% slippage; sells tolerate anything so exits always execute. */
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 10_000;

/** Creation price of a mint, as the (virtual quote, virtual token) reserve pair. */
interface CreationPrice {
  quote: bigint;
  token: bigint;
}

/** What we remember about a position we hold. */
interface HeldCoin {
  /** Slot of the batch on which the position first showed up in the account. */
  buySlot: number;
  /** Highest mark value seen since the buy, as (tokens * quote, token) of the peak. */
  peakNum: bigint;
  peakDen: bigint;
}

/** Mints seen, in first-seen order, with their creation price. */
const seen = new Map<string, CreationPrice>();
/** Mints already decided (bought, or skipped for good). */
const decided = new Set<string>();
/** Positions currently held, with their peak tracking. */
const held = new Map<string, HeldCoin>();
/** Mints with a sell order still in flight (don't double-sell). */
const sellPending = new Set<string>();

/**
 * Compare two prices given as (quote, token) reserve pairs.
 * Returns true when a/b >= c/d, i.e. a*d >= c*b, all exact bigint math.
 */
function priceAtLeast(aQuote: bigint, aToken: bigint, bQuote: bigint, bToken: bigint): boolean {
  return aQuote * bToken >= bQuote * aToken;
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const orders: Array<BuyInput | SellInput> = [];

    // Remember every mint this batch mentions, with its first-seen price. A CreateEvent
    // carries the true creation reserves; a mint first seen through a trade or a mark
    // falls back to the curve's latest reserves.
    for (const e of batch.events) {
      if (!seen.has(e.mint)) {
        if (e.event === 'CreateEvent') {
          seen.set(e.mint, {
            quote: BigInt(e.virtual_quote_reserves),
            token: BigInt(e.virtual_token_reserves),
          });
        } else {
          const curve = state.curves.get(e.mint);
          if (curve !== undefined && curve.virtual_token_reserves > 0n) {
            seen.set(e.mint, {
              quote: curve.virtual_quote_reserves,
              token: curve.virtual_token_reserves,
            });
          }
        }
      }
    }

    // Drop tracking for positions that are gone (sold, completed, flattened).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    for (const mint of [...sellPending]) {
      if (!state.positions.has(mint)) sellPending.delete(mint);
    }

    // --- Exits first: free slots and cash before deciding new buys. ---
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (sellPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || curve.virtual_token_reserves === 0n) continue;

      const tokens = holding.token_amount;
      const cost = holding.cost_lamports;
      const quote = curve.virtual_quote_reserves;
      const token = curve.virtual_token_reserves;

      // Track this position from the first batch it appears in.
      let info = held.get(mint);
      if (info === undefined) {
        info = { buySlot: state.slot, peakNum: tokens * quote, peakDen: token };
        held.set(mint, info);
      }
      // Mark value = tokens * quote / token. Peak is the highest mark value seen.
      if (tokens * quote * info.peakDen > info.peakNum * token) {
        info.peakNum = tokens * quote;
        info.peakDen = token;
      }

      // Mark value >= 2x cost  <=>  tokens*quote*1 >= 2*cost*token.
      const takeProfit =
        tokens * quote * TAKE_PROFIT_DEN >= TAKE_PROFIT_NUM * cost * token;
      // Mark value <= 0.6x cost  <=>  tokens*quote*5 <= 3*cost*token.
      const stopLoss =
        tokens * quote * STOP_LOSS_DEN <= STOP_LOSS_NUM * cost * token;
      // Peak armed at >= 1.3x cost and mark value <= 70% of the peak.
      const peakArmed =
        info.peakNum * TRAIL_ARM_DEN >= TRAIL_ARM_NUM * cost * info.peakDen;
      const trailing =
        peakArmed &&
        tokens * quote * info.peakDen * TRAIL_TRIGGER_DEN <=
          TRAIL_TRIGGER_NUM * info.peakNum * token;
      const stale = state.slot - info.buySlot >= MAX_HOLD_SLOTS;

      if (takeProfit || stopLoss || trailing || stale) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        sellPending.add(mint);
      }
    }

    // --- Entries: one momentum buy per fresh coin, in batch event order. ---
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (slots <= 0) break;
      const mint = e.mint;
      if (decided.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        decided.add(mint);
        continue;
      }
      const creation = seen.get(mint);
      if (creation === undefined) continue;
      if (curve.trades < MIN_TRADES) continue;
      // Price now >= 1.2x creation price (exact cross-multiplication).
      if (
        !priceAtLeast(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          creation.quote * MOMENTUM_NUM,
          creation.token * MOMENTUM_DEN,
        )
      ) {
        continue;
      }
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + tx) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      decided.add(mint);
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
