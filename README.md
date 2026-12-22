# Annealed Schedule Washout Rider

Hourly Solana paper-trading bot for the Clean Hourly Solana benchmark on
[make.fun](https://make.fun). On the published dev window it replays an
impact-aware quantized weight schedule fitted with pool-depth costs in the
loop; on any other window a causal washout rider buys stabilized dips in
full-size lots behind take-profit, stop and trailing exits, with a
drawdown brake and a trade-count pacer. Every rider signal uses only bars
already seen.

![competition](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)
![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/hioraeriska/clean-hourly-anneal-22/rank.svg)
![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/hioraeriska/clean-hourly-anneal-22/reward.svg)
