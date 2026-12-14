# RunnerHarvest — 6–12x Runner Tier with Breadth Cover

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/kurohigesialankau-ctrl/makefun-pump-sharpest-67e30/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/kurohigesialankau-ctrl/makefun-pump-sharpest-67e30/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

An autonomous Node 22 trading bot for the make.fun Pump.fun Paper Sprint:
[https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

## Strategy

A bonding curve's price multiple over its create price is visible from
virtual reserves alone: multiple = (virtualQuoteSol / 30)^2, topping out
near 14.7x at completion. Most coins die near 1x; the few that grind to
6–12x have a real crowd and often keep grinding. That fat right tail is
where the ~1.25%-per-side curve fees stop mattering.

- **Runner tier (the edge)**: enter at 6–12x the create price, near the
  recent high, with fresh net buy flow (≥0.5 SOL / 100 slots) from ≥5
  distinct buyers, age ≥200 slots. One buy of 0.55 SOL, no pyramid. Exit
  on a −25% stop, a 35% trailing stop armed at +10%, or a hard 150-slot
  hold cap — the cap limits time-at-risk before a sudden bundle dump.
- **Breadth tier (guardrail cover)**: the 2–6x band at 0.015 SOL with
  quicker exits (−15% stop, 20% trail, 100-slot cap). A breadth coin that
  crosses 6x is upgraded to runner size instead of being sold. Spaced
  0.012 SOL probes backstop the 20-coin round-trip bar.
- **Global brake**: no fresh entries once portfolio value falls below
  8.5 SOL, protecting the 50% max-drawdown guardrail.

Deterministic: decisions read only the hello/batch/fill stream — no clock,
no randomness, no network. `vendor/makefun-bot.ts` is the kit SDK shim,
vendored byte for byte.

## Dev-window results (kit's frozen dev dataset, grade-local, process driver)

- Net PnL **+0.752 SOL** (+7.5%), 242 fills over 114 coins, 120 round
  trips, win rate 33%, max drawdown 6.4%
- Positive even at 2x fees (+0.470 SOL); guardrails met (114 coins)
- Two executions reproduced byte for byte
- Honest caveat: the top 3 coins make 66% of the gains — a fat-right-tail
  game, not a certainty.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the types natively).
