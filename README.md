# stocks-race-24h-b203

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b203/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b203/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Breakout bot for the tokenized-stock race (NVDAX, QQQX, SPYX, TSLAX).
A core sleeve holds QQQX and SPYX from bar 34 to bar 1308. A breakout leg
buys the strongest empty symbol closing through its prior 184-bar high by
at least 30 bps, exiting on take profit, stop loss, max hold, or the exit
bar. A small SPYX pacer flips on a fixed cadence until the filled-trade
target is met. Long only, cash reserve kept, every order sized inside the
50% weight cap.
