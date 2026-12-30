# SPY Jackpot Rotation Five

![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)
![rank](https://make.fun/badge/predicted-options-all-week-01/Bounty-Hunter99/spy-jackpot-rotation-five/rank.svg)
![reward](https://make.fun/badge/predicted-options-all-week-01/Bounty-Hunter99/spy-jackpot-rotation-five/reward.svg)

Entry for [predicted-options-all-week-01](https://make.fun/bounty/predicted-options-all-week-01)
on [make.fun](https://make.fun), trading live on predicted.gg.

## Strategy

One SPY call at a time on the nearest 0DTE expiry (the next session
once past 15:30 ET). Each episode targets the next premium goal in
the rotation 0.5 / 1 / 2 / 3 / 5 dollars, picking the strike whose
Black-Scholes estimate sits closest to that goal. Premium is sized
to 99% of equity, built in slices of at most 24.5% of equity per
order. At +14% premium the bot sells everything and reopens the next
episode; at -7% it stops out and reopens. A same-day expiry still
held at 15:45 ET is flattened. Every order carries
`client_order_id` `mf1.<commit8>.<n>`.

## Run

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<first 8 of submitted commit> node bot.mjs
```

The sandbox entrypoint `main.ts` only copies `PREDICTED.json` to
`/output/PREDICTED.json`. No secrets live in this repository.
