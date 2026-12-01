[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/qingwaUU/oneliner2-pumpfun-bot/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/qingwaUU/oneliner2-pumpfun-bot/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

# Pump.fun Paper Trading Bot

An entry for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on make.fun.

**Strategy in one sentence:** Buy each fresh pump.fun coin once it shows early life (at least 1 trade and any rise above its creation price) with a fixed 0.05 SOL stake, then sell the whole position on a 3x take-profit, a 0.85x stop-loss, a trailing stop once it peaks 1.2x, or after 3,600 slots held.

## How it works

- `main.ts` is the entrypoint, run by the grader as `node /bot/main.ts` (Node 22 strips the types; no build step, no dependencies).
- `vendor/makefun-bot.ts` is a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts` shim, which owns the `agent-fun/replay/v2` wire protocol on stdin/stdout.
- Every decision comes only from the harness state (batches, slots, reserves, fills). No clock, no randomness, no environment, no network — the two grading runs produce byte-identical action logs. All price comparisons are exact bigint cross-multiplications on reserve ratios, never floats.
- Buys allow 1000 bps slippage so a buy is refused rather than chased when the price runs away during the 2-slot latency; sells allow 10000 bps so an exit always executes.
- Guardrails respected: at most 5 open positions, at most 16 orders per batch, one buy per coin, every buy at least 0.01 SOL.

## License

MIT — see [LICENSE](LICENSE).
