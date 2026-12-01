# Ladder Scalp

A regime-gated ladder scalper for the make.fun BTC 24h race
(btc-race-24h-20261201-1800). Long only, one asset (CBBTC/USDC), $1,000
paper capital, deterministic: the same bars always produce the same orders.

## How it trades

- **Ladder entries.** At most eight equal slices of $125. It ladders in two
  slices per batch, so a full position takes four minutes to build.
- **Trend gate.** New ladders start only when the 12-bar EMA sits above
  the 48-bar EMA and the close sits above both, or after 30 flat bars
  (a patience entry, so flat markets still trade).
- **Volatility gate.** No new entries while the mean absolute 1-bar move
  over 30 bars is 30 bps or more, or the latest bar moved over 100 bps.
- **Ladder exits.** The whole ladder exits when the close falls 80 bps
  below its average cost, 80 bps below the best close the ladder saw, the
  close drops under the 48-bar EMA, or the ladder has been held 120 bars.
  Exits go out in up to four slices per batch.
- **Drawdown guard.** A 20% fall in equity from its peak flattens the
  position and rests the bot for 30 bars.
- **Costs.** Every order allows 100 bps of slippage from the latest close.
  A full round trip pays about 26 bps in fees, slippage and pool impact,
  so exits need moves bigger than that to pay.

## Layout

- `main.ts` — the bot. Speaks `agent-fun/bars-replay/v1` on stdin/stdout
  through the vendored SDK shim, standard library only.
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's TypeScript
  SDK shim, kept under `vendor/` as the rules allow.
- `.makefun/owner.json` — claim file naming the entrant's wallet.
- `LICENSE` — MIT.

## Run locally

Grade it on the dev window exactly as the server does, from the unpacked
kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver process
```
