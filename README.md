# LunaPump — Velocity Scalp for Pump.fun Replay

[![make.fun bounty](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/IqbalRebel21/musecloe-lunapump-20261225/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/IqbalRebel21/musecloe-lunapump-20261225/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the `pumpfun-replay/v2` harness
(10 SOL paper capital, 6-hour Pump.fun bonding-curve replay, ranked by net PnL).

## Strategy

Extreme short-window price velocity on already-liquid curves tends to continue
for tens of seconds, then mean-revert hard. LunaPump trades only that window:

- **Entry**: real SOL reserve in a liquid band (so the per-reply size cap is
  meaningful), price up sharply over the last 30 seconds, and the move backed
  by broad buyer flow (unique buyers, buy-share, net inflow) — not one wallet.
- **Sizing**: pyramid with capped buys toward a fixed fraction of equity per
  position, at most 5 open positions; size halves in deep drawdown and new
  risk halts near the 50% drawdown guardrail.
- **Exit**: fast and mechanical — take-profit, stop-loss, trailing stall,
  sell-flow reversal, stale curve, or a hard time stop. No holding momentum.
- **Breadth guardrail**: when completed round trips are still below the
  20-coin minimum, entry thresholds relax so idle slots keep working.

No randomness, no wall clock, no network: all timing comes from event
timestamps in the harness stream, and ties break by mint address, so two runs
produce byte-identical order logs.

## Run

The grader runs the entrypoint directly (Node 22.18+, TypeScript as-is):

```sh
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout: reads `hello` / `batch` /
`done` lines and replies with one `reply` line of orders per batch.
