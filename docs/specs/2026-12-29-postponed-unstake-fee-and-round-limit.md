# A postponed unstake never runs dry, and how many rounds may exist

**Status:** implemented and deployed 2026-12-31 11:56:53 UTC (treasury code `5eb93420…`). Approved by Behrang,
2026-12-29. Decision 1 changed on 2026-12-30: the treasury no longer pays for a postponement, the hGRAM goes back
instead. The code was audited twice.

## Problem

**1. The payout queue can stop.** A deferred unstake waits as a bill and is paid when its round's bills
burn, one after the other. When the treasury is short of free coins at that moment, `burn_tokens` moves the
unstake to a later round as a new bill. The new bill carries only the gas money that is left. The deployed
wallets ask for enough gas for two burns (0.01202 GRAM in the sandbox), so a bill that is postponed twice
cannot pay for its third burn.

The new bill is made by the treasury, and only after a message reaches it. Two steps come first, and both are paid
with the bill's own coins:

1. The bill sends everything it holds to the collection (`bill_burned`).
2. In one transaction the collection sends `burn_bill` to the next bill, with `burn_bill_fee` attached, and then
   `burn_tokens` to the treasury with what is left.

When the coins don't cover the first of those sends, the collection's transaction fails as a whole (code 37). The
next bill is never told to burn, and the treasury never hears about this one, so it can't make the new bill. The
chain ends there, `last_bill_burned` is never sent, and the round stays `burning`. The first bill of a round lasts one
burn longer, because the treasury pays for its `burn_bill` (`burn_all_fee`). It isn't safe either: a review on
2026-12-30 burned a lone bill with the real `burn_all_fee`, and it failed at its 4th burn. The runs below started each
burn with more coins than the treasury sends, which hid this. A check of the chain before the upgrade must include
first and lone bills.

Run on 2026-12-29 in a scratch copy, three bills with exactly the wallet's minimum fee, the treasury kept
short of coins:

| Burn | Today | With this change |
|---|---|---|
| 1st | all three postponed | all three postponed |
| 2nd | all three postponed | paid when the coins are there, otherwise all three get their hGRAM back |
| 3rd | the second bill fails, the round stays `burning`, the third bill is stuck behind it | nothing left to burn |

If the bill that runs dry is the last one, the round is deleted instead, and `total_unstaking` counts that
unstake for ever. No coins leave the treasury in either form. The first is repaired by hand, by the
governor (`retry_mint_bill`, then `retry_burn_all` from the next bill).

It has been possible since 2024. In the 34 days to 2026-12-29 mainnet had 129 unstake bills, none was
postponed, and the smallest carried 0.0977 GRAM. So it needs a run on the pool, together with an unstake sent
with the bare minimum fee.

**2. The limit of 8 rounds.** `request_loan_v2` refuses the first bid of a round when 8 rounds already
exist. The limit dates from March 2024, when shorter validation rounds seemed likely. Behrang asked on
2026-12-29 whether two rounds, one validating and one held, are enough.

## In plain terms

When the pool can't pay an unstake yet, it writes the person a new ticket for the next round. Each new ticket
costs a little gas, and that gas comes out of what the person sent at the start. After two postponements
the money can be gone, and then the whole line behind that ticket stops.

After this change the pool looks at how much gas money the ticket still has. If it is enough for one more round and the
payout, the pool writes the new ticket. If not, it gives the hGRAM back, and the person can unstake again. The pool
never pays for a ticket, so its 10 GRAM reserve stays where it is.

Postponing exists for one case: an unstake, or many at once, larger than what one round brings back. Those people wait
one more round and are paid after the second. That still works for everyone, also with the smallest fee a wallet
accepts, because that fee sets money aside for exactly one postponement. A second postponement means something
unusual, such as a loss or coins locked in the elector. Then a ticket with the smallest fee ends, and its owner decides
again.

A ticket that carries more gas money can still be postponed more often, as today, and pays for it itself. The website
attaches more than the minimum. The treasury can't count postponements without new code in every bill.

Stakers send the same fee as today. Borrowers and integrators see no difference.

The main risk is the threshold: too low, and the old fault stays; too high, and a ticket with the smallest fee gets no
postponement at all. Tests cover both.

The number of rounds that may exist stays at 8. The normal state is three rounds, not two, because
bids for the next round open while one round validates and one is held. More important, a round that gets stuck
keeps its place. With no spare places, one stuck round stops all lending, and that costs far more than the
places do. No decisions needed.

## Definitions

**Concepts**

- **Round:** an entry in the treasury's `participations`, from its first bid until its last bill burns.
- **Bill:** the receipt of a deferred unstake. It holds the gas money for its own burn.
- **Postponed:** burned while the treasury is short of coins, and minted again in the next round that holds bills.
- **Stuck round:** one that does not leave `recovering` or `burning` until a person repairs it.
- **Barrier:** settled rounds wait in `ready_to_burn` behind an older round that still owes its reward.

**Formula parameters**

| Symbol | Meaning | Unit | Rounding / range |
|---|---|---|---|
| v | value the `burn_tokens` message arrives with | nanoGRAM | as received |
| F | `postponed_bill_fee`: gas and forward fees from this `burn_tokens` to the payout, one more burn included | nanoGRAM | each fee rounded up by the TVM, 6,595,806 at today's prices |

## Decision

**1. A bill is postponed only when it can pay for it. Otherwise the tokens go back.**

    postpone when a later round holds bills and v ≥ F, otherwise give the tokens back

The treasury adds nothing. F is compared with v before this transaction's own gas is paid, so F includes that gas.

F adds up, from the gas constants and the config's prices:

- gas of `burn_tokens` twice (this one and the next), `mint_bill`, `assign_bill`, `burn_bill`,
  `bill_burned`, `proxy_tokens_burned` and `tokens_burned`
- forward fees of `mint_bill`, `assign_bill`, `burn_bill`, `bill_burned`, `burn_tokens`,
  `proxy_tokens_burned` and `tokens_burned`

This is the share that `unstake_tokens_fee` and `unstake_all_fee` set aside for the "second try". So F must use the frozen
`gas::burn_tokens` (17,738) as they do, not a higher twin. With the twin F is 7.56 million, and bills with the minimum fee would
get no postponement at all, because all but the first arrive at their first burn with less. Measured with bills
that attached exactly the minimum fee, 1 to 8 in a round, in millions of nanoGRAM:

| Burn | Lowest v | Highest v | Against F = 6.60 |
|---|---|---|---|
| 1st | 7.20 (6.99 with a notification) | 7.93 | postponed |
| 2nd | 3.83 | 4.93 | paid, or given back |

The worst real gas of `burn_tokens` is above 17,738, so F is not an upper bound part by part. The forward fees cover the
difference, because they are counted for full cells. A test shows it: a bill with exactly F, minted past 8 rounds at
the deepest keys with 7 code versions, waits 30 days, burns behind another bill and still reaches the payout or the
give-back, also with 0 GRAM in the treasury.

The give-back is the branch that exists today for "no later round". It also writes a log, which the treasury's own coins
pay for (as today). The log is skipped when the treasury holds less than F above the collateral and the request fees, because
failing there would lose the tokens (the code of today has that gap).

If prices rise between the unstake and its first burn, F rises with them and the tokens go back. That is the safe side. A
rise after a postponement is not, see Out of scope.

*Margins*, measured by the audits on 2026-12-30, in nanoGRAM:

| | Live keys, 1 code version | Deepest keys, 1 version | Deepest keys, 5 versions |
|---|---|---|---|
| First arrival with the exact minimum fee, above F | 647,588 | 288,388 | 209,836 |
| The same with an ownership notification | 406,322 | 31,904 | -16,212 (given back at the first burn, nothing lost) |
| Left at the end of a bill with exactly F, 30 days, costliest give-back | 560,800 | 212,200 | 78,800 |

Mainnet has one version of each code, both library cells (read from the chain on 2026-12-30). A release that adds code
versions, or makes `burn_tokens`, the parent or the wallet costlier, must measure this again.

*F counts library code.* The forward fees of `mint_bill` and `assign_bill` are counted for a collection and a
bill whose code is a library cell, as on mainnet. With full code F is too low, like `unstake_tokens_fee` and
`burn_all_fee`. A comment beside `postponed_bill_fee` says so.

Rejected:

- **A top-up from the treasury** (the first approved version). In a pool that is lent out it spends the 10 GRAM storage
  reserve, for a case where paying soon is unlikely anyway. Behrang, 2026-12-30: "it's better to return hGRAM to owners
  and let them decide again, instead of paying from the treasury's reserved balance".
- **A higher minimum fee in the wallet.** The fee is compiled into deployed wallets, so it would reach new
  ones only, and it would move the limit from two postponements to three.
- **A collection that skips a bill without gas.** That needs new collection code and a migrator, does not
  cover rounds that already exist, and leaves the skipped unstake unpaid.
- **At most one postponement for every bill, whatever it carries.** It needs a counter in every bill, so new bill and
  collection code and a migrator.

**2. The limit stays at 8 rounds** (decided by Behrang on 2026-12-29).

*What is right about two rounds.* The pool's coins are locked in the validating round and the held round, so
a third round of stake needs new coins. When rounds get shorter, a low limit costs a few hours of validating at
most. A cut to 6-hour rounds would need a new treasury anyway: the auction closes 4 hours before the stakes
are sent, which leaves too little time to bid.

*Why the limit can't be two.* Bids for the next round open when a round starts. At that moment one round
starts validating, the one before it is held for about 9 more hours, and the new one is created. That is three
rounds, every time.

*Why three is too tight.* A stuck round keeps its place:

- **Stuck in `recovering`:** later rounds settle, but they wait behind the barrier and keep their places too.
- **Stuck in `burning`:** later rounds go on, but one place is gone until the repair. The fault in Problem 1
  is one way to get there.

| Limit, the open round included | First bid refused, after the stuck round should have settled | First round with no loans | Stuck in `burning` |
|---|---|---|---|
| 3 | 9 hours | 25 hours | the next round can't open, lending stops |
| 5 | 1.9 days | 2.6 days | lending goes on |
| 8 (today) | 4.2 days | 4.8 days | lending goes on |

A round with no loans costs the pool about 2,800 to 3,600 GRAM of gross reward at today's size and yield. A
repair can need the multisig or a treasury upgrade. The Loan freeze fix took two days from report to deploy.

*What a lower limit saves.* The worst-case gas, measured on 2026-12-29:

| | 8 rounds | 5 rounds | 3 rounds |
|---|---|---|---|
| `deposit_coins` | 27,052 | 23,275 | 20,882 |
| `revise_loan`, deepest book | 276,888 | 275,013 | 273,763 |

From 8 to 3 that is 0.0004 GRAM a deposit, and only in the worst case. The gas tests would not get faster
either: their time goes to books of 100 bids. The limit has no test of its own today, so this release adds one.

## Changes

- `contracts/treasury.fc`: new `postponed_bill_fee()` beside `burn_tokens`, not in `utils.fc`, because a function
  there would change the code of the wallet, the collection and the bill. `burn_tokens` gives the tokens back
  when v is below F, too. The log is skipped when the treasury has no coins of its own.
- `contracts/imports/constants.fc`: new `gas::burn_tokens_cost = 25000`, the record of what the op can cost, like the other
  frozen constants have. F does not read it.
- `tests/MinGas.spec.ts`: the postponement tests. The comment above the present four-postponement test is corrected.
- `tests/MaxGas.spec.ts`: `burn_tokens` is measured with 8 later rounds, the deepest keys and 5 code versions, in the
  postpone branch and in the give-back branch, and checked against the twin.
- `tests/Loan.spec.ts`: the round limit.
- `docs/architecture.md` (the unstake flow, repairing the burn chain), `docs/integration.md` (the unstake rollback also
  comes with a later round left, and log 4 can be skipped) and `CHANGELOG.md`.

## Invariants

- **Books:** `total_coins` and `total_tokens` change exactly as today. `total_unstaking` falls when tokens go back, as
  it does today without a later round.
- **Coins:** a postponement costs the treasury nothing. A give-back costs it the log, as today.
- **No burned bill is lost:** it is paid, minted again with enough for its end, or its tokens go back.
- **Payout order and rate:** unchanged. A postponed unstake is still paid at the rate when it burns.
- **Other contracts:** the wallet, parent, collection, bill and loan code hashes stay the same (checked with the
  prototype).

## Compatibility

- Code only: no storage change and no migrator. No message changes shape.
- Bills that exist at the upgrade are covered from the next postponement that reaches the treasury. One that was
  already postponed twice (a lone or first bill: three times) may be dry before that, and is repaired by hand, as today. Before the upgrade, check on
  chain that no such bill exists.
- Rounds in flight are not touched. Readers need no change.

## Acceptance criteria

All in `tests/MinGas.spec.ts` unless another file is named.

- [x] Unstakes with exactly the wallet's fee, alone and four in a round, with live and with the deepest keys, are
      postponed once and then paid. The treasury adds nothing.
- [x] The same unstakes, when the coins are missing at the second burn too, all get their hGRAM back. No transaction
      fails, the round is deleted and `total_unstaking` is 0.
- [x] Bills that carry 0.1 GRAM more are postponed seven times on their own coins, then paid or given back.
- [x] With 0 to 10 GRAM in the treasury at both burns, no unstake is lost, with and without a later round.
- [x] With 1,000 GRAM of collateral, or 30 GRAM of request fees, and nothing else in the account, the balance does not fall
      below it at either burn.
- [x] `burn_tokens` with exactly F postpones, and with 1 nano less gives the tokens back.
- [x] A bill minted with exactly F reaches its end in the hardest case (8 rounds, deepest keys, up to 7 code versions, 30 days,
      between two other bills), paid and given back, also past 7 later rounds with the log.
- [x] The burns in these tests start with no more coins than the treasury attaches by itself.
- [x] The new tests fail on the old code where the fault shows.
- [x] A postponed bill with no later round still gives the tokens back (`tests/Wallet.spec.ts`).
- [x] With 7 rounds in place the first bid of an eighth is taken, and with 8 it is refused with 201 and its
      coins come back (`tests/Loan.spec.ts`).
- [x] The gas of `burn_tokens` is at most `gas::burn_tokens_cost` (`tests/MaxGas.spec.ts`).
- [x] The code hashes of the wallet, parent, collection, bill and loan do not change.
- [x] All test files pass, with the type check and lint.

**Results (2026-12-30).** Treasury code hash `5eb93420…`. The other six hashes are the same as before. 19 of the new tests fail
on the old code. `burn_tokens` uses at most 22,537 gas (give-back) and 21,598 (postpone). Two money audits, told to prove it
correct and to make it lose money: no blocking finding. Code review of this version: no failing case in the contract. It
found the hardest-case test too easy (the bill was the last of its round) and two inexact comments, all corrected.

## Out of scope

- The second Loan-code release (fee budget for the full loan code, the `loan_codes` cleanup).
- Any change to the wallet's fee.
- Automatic repair of a stuck round.
- A rise of gas and forward prices between a postponement and the next burn, when the coins are missing again. The bill
  was minted with coins counted at the old prices, so its give-back can run out of gas in the owner's wallet. The
  hGRAM then stays in the wallet's `unstaking` amount while the round finishes, until the governor sends `retry_mint_bill`
  (read in the code, not run). With exactly F it takes a rise of about 15% with live keys and 5% in the extreme case. A
  bill with the minimum fee arrives above F, so about 33% (estimate). Payouts stand at least 50%. It needs a config vote
  in that window and a second shortage. The live code has the same weakness.
- A wait of about 6 months between two burns with 5 code versions, or about 14 months with one (estimate), does the same.

## Open questions

None.
