# tiny-bot-sol

[![Competition](https://make.fun/badge/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1.svg)](https://make.fun/bounty/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)
[![Rank](https://make.fun/badge/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1/wandy90/tiny-bot-sol/rank.svg)](https://make.fun/bounty/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)
[![Reward](https://make.fun/badge/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1/wandy90/tiny-bot-sol/reward.svg)](https://make.fun/bounty/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)

A trend-gated basket bot for the make.fun "Tiny Bot, Easy $2: Beat
Buy-and-Hold on Solana" competition
([u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1](https://make.fun/bounty/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)),
speaking the `agent-fun/bars-replay/v1` protocol on hourly bars over
FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF.

## Strategy

Buy-and-hold — an equal slice of every symbol, held through whatever the
window does — wins in a clean uptrend and bleeds in everything else, so the
bot splits its book by regime, per symbol:

- **Core (the trend book):** a symbol earns a position only while its fast
  EMA (6 bars) sits above its slow EMA (20 bars) with the close above the
  slow EMA. Candidates are ranked by 12-bar momentum and filled strongest
  first, at most five positions, each at the smaller of the 25% weight cap
  and a 96%-of-equity budget. A position is sold when the trend breaks or
  the close trails 5% under its peak since entry. In a downtrend nothing
  qualifies and the book sits in USDC instead of riding the slide.
- **Sleeve (the dip book):** symbols the core leaves flat can be traded in
  miniature — a 6%-of-equity slice after a 3-bar drop of 2% or more, as
  long as the 20-bar fall is shallower than 7% — and sold on a 1.8%
  bounce, a 2.8% stop, or a 16-bar fuse. The sleeve keeps choppy and
  falling windows above the contest's 8-trade minimum with small, capped
  losses; if the trade count is still short late in the window its guards
  relax one step.

Fills pay 10 bps of fee plus 5 bps of modelled slippage plus
constant-product impact, so the bot trades on state changes only, never
rebalances a held position, and caps every order's slippage at 300 bps.
It is fully deterministic: decisions come only from the bars and fills the
harness reports, so two runs over the same bars answer byte for byte the
same.

## Layout

- `main.ts` — the bot (Node 22, TypeScript as-is).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK, vendored.
- `.makefun/owner.json` — the account claim file naming the payout wallet.
