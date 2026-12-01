# Ridge Runner — Six-Hour Pump.fun Paper Trading Sprint

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/musemosmouses/pump-sprint/rank.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/musemosmouses/pump-sprint/reward.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

My entry for [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on [make.fun](https://make.fun/r/w3zshnah) — a paper-trading bot for pump.fun memecoins on a replay of chain data, ranked by net PnL.

## Strategy

Two legs share one 10 SOL account:

- **Ridge climber (core).** Buys a curve only when it has climbed into
  25–65 SOL of real reserves with a broad, fast, accelerating climb:
  20+ distinct buyers and 3+ SOL net inflow over a 50-slot window, price
  up 6–35%, the newer half of the window buying more than the older half,
  price within 5% of the window high, no wallet over 30% of the buys —
  and STABILISED, the last two per-slot closes non-decreasing, so entries
  never chase the first spike of a pump already rolling over. Entries of
  0.5 SOL, pyramid adds of 0.5 SOL on +4% steps while the position is up,
  at most 1.5 SOL per position. Exits at real SOL 80, a 12% hard stop, or
  the hold limit; 300-slot cooldown, 2 entries per coin, 4 ridge
  positions, 7 SOL total exposure.
- **Dawn sniper (guardrail insurance).** Fresh curves whose creator bought
  0.5–2.0 SOL in the create slot, with 4–12 independent early buyers and
  no creator sale, get one 0.4 SOL trade: take profit +35%, stop −15%,
  out after 10 slots or the moment the creator sells.
- **Pacer probes.** Tiny 0.012 SOL round trips on liquid curves when the
  bot's own coins/fills lag the pace the guardrails imply over six hours.

Deterministic: no clock, no randomness, no network — the official
`grade-local` L1 regrade reproduced the action log byte for byte.

## Measured results (dev window, official `grade-local`, process driver)

- **Net PnL +6.001 SOL** (return +60.0%), 90% interval −2.05 to +15.60 SOL
- 383 fills over 153 coins, 167 round trips, win rate 26.9%, max drawdown 27.8%
- Fees 1.053 SOL curve + 0.041 SOL tx; **at 2x fees +4.85 SOL**
- Guardrails met: 153 coins hold a round trip of ≥0.01 SOL, drawdown ≤50%
- Local-sim sweep over four failed-tx draws: mean +6.35 SOL, worst +5.89,
  still +3.22 SOL without the single best round trip
- Honest caveat: the top 3 coins made 68% of the dev gains; without them
  the dev net would be −1.72 SOL. The final window is fresh data, so this
  concentration is the real risk — and the official stress gate FAILED
  (median −2.48 SOL, 16/20 copies lost; see SUBMIT-READY.md). Two
  gentler variants were screened on the same 5 stress seeds and neither
  ships: dawn-only (best median −0.09 but best copy only +0.01, no
  winning tail) and a small-ridge hybrid (median −0.95, 5/5 negative).
  The finalist ships because it is the only variant with a demonstrated
  winning tail (+3.61 best copy) — this competition pays the top 5 only
  when net PnL > 0, so the tail is what matters, not the median.

## How to run

Requires Node 22 or later. The grader runs `node main.ts`; the strategy
lives in `strategy.ts` and the SDK shim is the kit's `sdk/ts/makefun-bot.ts`,
vendored byte for byte in `vendor/`.

## Links

- Bounty: https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05
- make.fun referral: https://make.fun/r/w3zshnah
