# Creator Conviction Shadow

![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Tuapaaas/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Tuapaaas/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)

Entry for the make.fun bounty **Pump.fun Paper Sprint: Sharpest 6h Trader Wins**
(`u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe`), harness
`agent-fun/replay/v2` (pumpfun-replay/v2). Paper trading only: the bot trades
10 SOL of simulated money on a replay of pump.fun bonding-curve events. No
real funds, no real orders, nothing here is financial advice.

## Strategy

Most curve bots chase price — breakouts, launch snipes, buy-pressure
momentum — or fade it with dip reversion. This one chases **alignment**: it
only puts real size behind a coin whose own creator is still a net buyer
after launch, and only when independent large buyers confirm the creator is
not alone.

### Main sleeve — creator conviction

A coin becomes a candidate when, from the events seen so far in the replay:

- the creator is net long at least 0.8 SOL (creator buys minus creator
  sells), across at least two buys (or one buy of 1 SOL or more), with
  lifetime creator sells at most 15% of creator buys;
- the creator's most recent buy is fresh (within 900 slots);
- at least 10 distinct buyers and at least 2 distinct non-creator "whale"
  wallets (buys of 0.4 SOL or more from net-long wallets) have shown up;
- aggregate buy volume is at least 1.15x sell volume;
- the curve already holds 4–82 SOL of real reserves (depth, but clear of
  the completion cliff), the coin is 25–7,000 slots old, and price is no more
  than 1.8x its birth price (no chasing a coin that already ran).

Stake is 0.4 SOL, always clipped to 92% of the harness size cap
(`max_order_bps_of_real_reserve`), and skipped if the clipped stake would be
under 0.05 SOL. At most 4 main positions run at once, leaving one of the 5
position slots for the probe sleeve, and no new main entries open if
estimated equity falls below 8.2 SOL (drawdown guard).

Exits mirror the entry thesis:

- **creator dump** — the creator sells 0.25 SOL (or 40% of their entry-time
  net, if smaller) after we enter: thesis broken, leave immediately;
- stop-loss at −14% estimated net of curve fees, take-profit at +160%;
- trailing stop armed at +50%, exiting on a 26% giveback from the peak;
- time stop after 8,000 slots; liquidity exit if real reserves fall under
  55% of their entry level.

### Probe sleeve — guardrail coverage

The bounty guardrail needs a round trip of at least 0.01 SOL on at least 20
coins with max drawdown at most 50%. A conviction signal might stay rare in a
6-hour window, so a separate sleeve runs pace-aware 0.016 SOL round trips on
liquid coins (real reserves, several buyers, buy volume not collapsing),
at most one at a time, spaced at least 220 slots apart, targeting 24 distinct
coins with the desired count growing as the window elapses. Probes exit after
100 slots, at +15%, or at −12%.

## Determinism and hygiene

- No clock, no network, no randomness, no environment reads: the same replay
  produces byte-identical action logs on both grading runs.
- No diagnostic output at all — stderr stays empty, far under the 1 MiB cap.
- Orders carry deterministic client ids; exits use wide slippage tolerance so
  a must-leave sell does not bounce, entries use tighter tolerance.
- One buy attempt per mint, ever; failed sells retry only after a cooldown.

## Run

The entrypoint is `main.ts` (Node 22+, type-stripping, zero dependencies),
speaking `agent-fun/replay/v2` on stdin/stdout via the vendored shim in
`vendor/makefun-bot.ts`:

```sh
node main.ts
```

Local grading with the competition kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

## Disclaimer

Paper-only research code for a replay competition. It does not trade real
assets and must not be used to do so. Past replay behaviour says nothing
about any future window.

## License

MIT — see [LICENSE](LICENSE).
