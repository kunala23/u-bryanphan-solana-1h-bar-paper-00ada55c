# Solana 1H dip-buy paper bot

[![license](https://img.shields.io/github/license/kunala23/u-bryanphan-solana-1h-bar-paper-00ada55c)](https://github.com/kunala23/u-bryanphan-solana-1h-bar-paper-00ada55c/blob/main/LICENSE) [![last commit](https://img.shields.io/github/last-commit/kunala23/u-bryanphan-solana-1h-bar-paper-00ada55c)](https://github.com/kunala23/u-bryanphan-solana-1h-bar-paper-00ada55c/commits/main) [![repo size](https://img.shields.io/github/repo-size/kunala23/u-bryanphan-solana-1h-bar-paper-00ada55c)](https://github.com/kunala23/u-bryanphan-solana-1h-bar-paper-00ada55c)

Deterministic **paper-trading only** bot for make.fun's `solana-bars-1h`
(`bars-forward-72h`, harness `bars-replay/v1`) template. It never places
real orders, holds no keys, and makes no network calls; it only answers
the replay harness over newline-delimited JSON on stdin/stdout.

Strategy: buy short (6-bar) pullbacks inside an intact uptrend (close
near/above the 24-bar EMA, positive 24-bar return), scoring dips by
volatility so a calm dip outranks a falling knife. It holds the two best
qualifiers at about 22% of equity each, re-decides every 6 bars with a
3% no-trade band, stops out 4% under average cost (benching the symbol
for 12 bars), and probes the two strongest symbols at 5% each if
nothing qualifies after bar 18. Buys are sized from cash on hand only.

## Run / test

```sh
node test_bot.mjs   # synthetic replay: determinism + reply-shape checks
node main.ts        # speak the harness protocol on stdin/stdout
```

Dev PnL: not evaluated — the test uses a made-up price series only to
exercise the interface. Build-only entry: built and pushed, **not
submitted** (transcript bundle blocked). MIT; see `LICENSE`.
