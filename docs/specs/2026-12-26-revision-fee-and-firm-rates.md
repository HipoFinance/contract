# Revisions pay their own cost, and extending the auction raises the price

**Status:** implemented and deployed 2026-12-30 16:56:22 UTC (treasury code `ae42bacd…`). Approved by Behrang,
2026-12-27; spec and code each audited twice. All acceptance criteria are met since 2026-12-28.

## Problem

Every `request_loan_v2` pays the full request fee, about 0.73 GRAM. That fee prepays one loan's whole
life: the stake at the elector, the recovery, the burn and the masterchain storage. A borrower who
changes a standing bid pays it again, although the loan's life still happens once. The second fee pays
for nothing and becomes surplus. The change itself costs about 0.003 GRAM of gas in an ordinary round.

The four rounds from 2026-12-23 to 2026-12-26, read from the chain:

| Round | Revisions | Of them, moved the close | Fees paid for revisions |
|---|---|---|---|
| 1798065928 | 5 | 0 | 3.7 GRAM |
| 1798131464 | 23 | 0 | 16.8 GRAM |
| 1798197000 | 194 | 155 | 141.7 GRAM |
| 1798262536 | 25 | 19 | 18.3 GRAM |

The second problem is that extending the auction commits nobody to anything. A raise of any size pushes the
close back, and until the last window a revision may lower its rate again. In the busiest round 84 raises
of less than 1 GRAM per million added 87 of the 178 minutes the close moved. Two borrowers there bid up to
85 and 81 GRAM per million, extended the auction on the way, dropped back to about 51 and won.

## In plain terms

**A borrower pays the request fee once.** The first bid of a round pays it, as today. Changing that bid
later costs about 0.02 GRAM for gas. Whatever else the borrower attached is added to its collateral and comes
back with it. The price of a seat does not change, so this is no discount.
Hipo gives up the extra fees, which were about 4 to 142 GRAM a round in the rounds above.

**One catch.** The repeated fee has a second job today. A bid in the last 15 minutes pushes the close
back, up to a fixed deadline. Someone could keep pushing until the deadline, then place a last bid that
nobody has time to answer. That takes about 16 sends, so it costs about 12 GRAM today. If a change costs
only gas, it costs about 0.3 GRAM. We propose that a change which pushes the close back also pays for the
minutes it adds: a full request fee for a full 15 minutes, almost nothing for a few seconds. Holding the
auction open alone would then cost the same as today. In a real bid war the answers come seconds
apart, so they add little: the busiest round would have cost 12.3 GRAM instead of 141.7.

**Extending has a price.** A standing bid may never lower its rate. Once the auction is in its closing
minutes, any change must also raise the rate by at least 1 GRAM per million. Whoever keeps the auction open
climbs with every step and pays that rate if it wins. Holding it open alone for the full four hours takes at least 16
raises, so 16 GRAM per million more, on top of about 12 GRAM in fees. A bidder that loses pays only the fees,
because its seat fee goes back with its collateral. That is why the charge for minutes stays.

A mistyped high bid can no longer be corrected, and a borrower who raised in a war cannot come back down.

**What stays the same:** the ranking, the minimum rate, the close times, and what stakers and the pool
receive. Borrower software that sends the full fee with every change keeps working. Software that lowers a
rate, or raises it by less than 1 in the closing minutes, gets those changes refused. Ours needs an update
first, and other borrowers need notice.

**The main risk** is in the fee: if a change paid less than its gas, the treasury would cover the rest.
A person can choose bids that make the list costly to update, so the gas part is set above the worst list
of 100 bids that the audit could build. No decisions needed.

## Definitions

**Concepts**

- *New bid*: a `request_loan_v2` from a borrower with no standing request in the round.
- *Revision*: a `request_loan_v2` from a borrower that has one. It replaces the request.
- *Request fee*: the total of `request_loan_fee()`, the first value of `get_treasury_fees`.
- *Close*: the later of the base close (four hours before `participate_since`) and the stored close.
- *Zone*: the last 15 minutes before the close. A bid accepted there moves the close.
- *Last window*: the last 15 minutes before `participate_since`.
- *Rate*: `seat_fee / loan_amount`, compared exactly by cross-multiplying. "Per million" is per 1,000,000 GRAM
  of loan.
- *Snipe*: a last bid placed when nobody has time left to answer.

**Formula parameters**

| Symbol | Meaning | Unit | Rounding / range |
|---|---|---|---|
| T | request fee at the time of the revision | nanoGRAM | as `request_loan_fee()` returns it |
| G | `get_compute_fee(gas::revise_loan, false)`, the gas part, with the new constant `gas::revise_loan` = 300,000 | nanoGRAM | as the network computes it, 0.02 GRAM today; G < T, because T contains 365,000 gas at the same price |
| W | `auction::extension` | seconds | 900 |
| E | the close when the revision arrives | unix seconds | now < E, or the revision is refused |
| D | `participate_since` | unix seconds | |
| M | seconds the revision adds to the close | seconds | 0 to 899 |
| R | revision fee | nanoGRAM | rounded up, G ≤ R < T |
| s | minimum raise in the zone, a constant | nanoGRAM per GRAM of loan | 1,000, which is 1 GRAM per million |

## Decision

1. **A new bid pays T**, as today, wherever in the round it lands.
2. **A revision pays R** and not T:

   ```
   M = max(0, min(now + W, D) − E)   in the zone, else 0
   R = G + ceil((T − G) × M / W)
   ```

   `stake_amount = incoming value − R + old stake_amount`.

   `gas::revise_loan` is separate from `gas::request_loan`, which stays part of T and rises from
   70,000 to 81,000, as the gas criterion asks: a revision that takes the eviction measured 74,903 with seven other
   rounds open. That adds 0.0007 GRAM to T. It is
   measured on ordinary books, and the contract does not enforce it. Bidders choose their rates, loans and
   addresses, so they can make the dictionaries deep. In the money audit the worst book of 100 bids took 276,454
   gas for a revision, even with addresses nobody could really find, and the count per level gives the same
   ceiling. A new bid's T covers that many times over, a revision's fee must cover it alone.
3. **A revision may not lower its rate**, at any time before the close. It is refused with exit 201 when
   `seat_fee × old_loan_amount < old_seat_fee × loan_amount`: the last window's check, now without its
   time condition. The loan may still be lowered, except in the last window, as today.
4. **A revision in the zone must raise its rate by at least s**, or it is refused with exit 201. With both
   rates in nanoGRAM per GRAM, it is accepted when

   ```
   seat_fee × 10^9 × old_loan_amount ≥ old_seat_fee × 10^9 × loan_amount + s × loan_amount × old_loan_amount
   ```

   A change at the same rate is refused there too, and not accepted without an extension: a larger or
   smaller loan at the same rate can change who fits, and nobody would get time to answer it. Before the zone
   any raise is accepted, because it does not extend anything. This check runs where the last window's check is
   today, after the stake ceiling check, so the products stay far below 2^256. After the first bid in the zone the close is
   never more than 15 minutes away, so from then on every revision is in the zone.

**Why a step.** With firm rates alone, a borrower could still extend with raises of 0.01.

**What the rules would have done in the two rounds with a bid war.** An estimate: every borrower raises only
when it is out of a seat, by the step or by what it needs, and stops at the highest rate it really bid.

| Round | Raises in the zone, real / estimated | Seat fees of the winners, real / estimated |
|---|---|---|
| 1798197000 | 157 / 119 | 359.6 / 410 GRAM |
| 1798262536 | 19 / 9 | 243.5 / 241 GRAM |

In the second round all five outside bids fitted, and the borrowers still raised as if one of them would not. The
estimate copies that by assuming four seats. If borrowers bid more carefully because they cannot retreat, and stop at 75, the first round gives 75 raises
and 377 GRAM. Counting the revision fees, Hipo took in 501 and 262 GRAM in these rounds. With the new rules
it would take in about 390 to 420 and about 244.

**Why the seconds are charged.** Adding the four hours between the base close and D costs 14,400 / 900 =
16 request fees, about 11.7 GRAM, however many revisions share it. This keeps the price of the snipe that
`2026-11-17-soft-close-four-hours.md` relied on. For all revisions of a round together it is also the
most this part can cost while `participate_since` does not move.

| Round | Today | Gas only | Gas and seconds |
|---|---|---|---|
| 1798065928 | 3.7 | 0.10 | 0.10 |
| 1798131464 | 16.8 | 0.46 | 0.46 |
| 1798197000 | 141.7 | 3.88 | 12.29 |
| 1798262536 | 18.3 | 0.50 | 2.81 |

**Why the loan may still shrink.** An honest borrower needs it when others take the room. A cut before the
last window leaves the others at least 15 minutes to use the room it frees.

**Rejected**

- *The full request fee for every revision in the zone.* In the busiest round 155 of 194 revisions were
  there, so most of the waste would stay.
- *The minimum raise without the charge for minutes.* A bid that ends without a seat could step up all the way
  to D and pay only gas, because a seat fee is paid only by a loan.
- *Charging the raise to losers too.* It would make bidding against others a cost even for those who get
  nothing, which is the waste this change removes.
- *Proxy bidding*, where the treasury raises a bid up to the borrower's limit. How many loans fit is known
  only at decide, so it means a new auction design.
- *A seat fee total that may not fall.* It would also stop a large bid from crowding others out and then
  shrinking, but it blocks the honest shrink above.
- *`gas::request_loan` as the gas part.* Both money audits built books where a revision costs more.
- *Refusing a revision that uses too much gas.* Someone could make the list costly and block everyone's answers.
- *Charging the actual gas used.* The gas is not final when the collateral is computed.

## Changes

- `contracts/treasury.fc`, `request_loan_v2`: compute the moved close before the collateral, charge R on a
  revision, use the same moved close for the stored one. Take the rate check out of the last-window block and
  add the minimum raise in the zone. Update the comment on `total_request_fees`. A small function gives the
  revision fee. It is in this file because a function added to `contracts/imports/utils.fc` changes the code of
  the wallet, the collection and the bill, which has to stay what mainnet runs.
- `contracts/imports/constants.fc`: the minimum raise, `auction::min_raise`, `gas::revise_loan`, and the raise
  of `gas::request_loan` to 81,000.
- `contracts/schema.tlb`, `docs/architecture.md`, `docs/integration.md`, `graphs/04-request-loan.dot`: the
  revision fee, its upper bound, the two rate rules, and what to attach to a revision.
- Tests as listed under Acceptance criteria, and `CHANGELOG.md`.
- Other repos, before the upgrade: `fleet-borrower` (it lowers a rate when the reason for a raise is gone,
  and may raise by less than the step) and `borrower` (an owner who lowers the configured bid mid-round would be refused).

## Invariants

- **One prepaid request fee per standing request.** `total_request_fees` moves only when the number of
  requests does. A revision already leaves it alone.
- **The treasury never pays for a revision.** R is at least G, and G covers a revision in the deepest book of
  100 bids. A revision that evicts a request can use more gas (425,625 in the audit). The evicted request's own
  prepaid fee pays for that and for its refund.
- **Collateral is conserved.** `total_borrowers_stake` rises by exactly what `stake_amount` rises by, the
  incoming value less R, and every collateral check runs on the new amount.
- **No revision pays more than today**, because R < T.
- **The soft close still gives 15 minutes to answer**, up to D. When and how far the close moves is
  unchanged.
- The exchange rate, the pool floor and the loan's settlement are not touched.

## Compatibility

- **Storage:** no change and no migrator. Standing requests stay valid across the upgrade.
- **Messages and getters:** no change. `get_treasury_fees` index 0 is the fee of a new bid and an upper
  bound for a revision, so no new getter is needed.
- **Existing senders** attach the full fee on a revision. The rest now becomes collateral. It adds up, by
  about 0.71 GRAM per revision, so a borrower close to the stake ceiling can reach it (exit 109). A
  borrower keeps a few GRAM of room under the ceiling. With no room left it attaches G, which still buys the
  300,000 gas.
- **A revision that attaches less than R** pays the rest from its spare collateral, as today. It is
  refused with 102 if the collateral then falls short. The attached value also limits the gas a revision may use,
  so `docs/integration.md` says to attach at least 1.5 × G (0.03 GRAM today), and the request fee when unsure.
- **Other borrowers' software:** a lower rate, or a raise under the step in the zone, now bounces with 201 and the
  standing bid stays. In round 1798197000, 95 of the 157 revisions in the zone would have been refused.
- **Upgrade:** treasury code only. The two borrower programs are released, and borrowers told, before it. It is
  sent only when no standing bid can still be revised: after the close, or before the first bid of the next
  round. Otherwise a borrower that bid high under the old rules could not come back down. The multisig order
  runs when the last signer signs, so this is checked just before the last signature, and
  `scripts/upgrade_treasury.md` gets the step. `upgrade_code` is also refused (exit 111) while a round is
  distributing.

## Acceptance criteria

- [x] A new bid adds exactly value − T to its collateral, before the zone and in it
      (`tests/RequestFees.spec.ts`).
- [x] A revision before the zone adds exactly value − G, and `total_request_fees` does not move
      (`tests/RequestFees.spec.ts`).
- [x] With 100 bids whose rates, loans and addresses make the dictionaries as deep as possible (made-up addresses,
      every wallet a fork) and 8 rounds open, a revision without an eviction uses less than `gas::revise_loan`
      (300,000), and one with an eviction uses less than 450,000. The surplus falls in neither. If the first
      fails, `gas::revise_loan` is raised and stays under 365,000 (`tests/MaxGas.spec.ts`, where the check of
      every gas constant asks for its measurement).
- [x] A revision in the zone pays R for M = 0, 1, 450 and 899, rounded up, and never more than T
      (`tests/RequestFees.spec.ts`).
- [x] Revisions that hold the close open to D, each raising by the step, pay at least 15 request fees in total
      and end at least 16 GRAM per million higher. Once the close is at D a revision pays G (`tests/SoftClose.spec.ts`).
- [x] When `participate_since` moves earlier than the stored close, M is 0 and the fee is G
      (`tests/SoftClose.spec.ts`).
- [x] After 50 revisions in an ordinary book the surplus has not fallen, and each costs no more gas than its fee
      (`tests/RequestFees.spec.ts`).
- [x] A refused or evicted request gets back all its collateral, including what its revisions added
      (`tests/RequestFees.spec.ts`).
- [x] A revision one nanoGRAM under its old exact rate, above the minimum rate, is refused with 201 before the zone, in the zone and
      in the last window, and leaves the state unchanged. An equal rate is accepted
      before the zone (`tests/SoftClose.spec.ts`).
- [x] In the zone a raise of exactly 1 GRAM per million is accepted, and one nanoGRAM of seat fee less is refused
      with 201, with the same loan, a smaller one and a larger one (`tests/SoftClose.spec.ts`).
- [x] A smaller loan is accepted at the same rate before the zone and with the step in it, and refused in the
      last window
      (`tests/SoftClose.spec.ts`).
- [x] `request_loan_v2` stays under `gas::request_loan` (81,000) in the worst cases already tested, now with other
      rounds open too. If it does not, `gas::request_loan` is raised to fit (`tests/SoftClose.spec.ts`, `tests/MaxGas.spec.ts`, `tests/MinGas.spec.ts`).
- [x] `npm run check` passes.
- [x] `fleet-borrower` and `borrower` send no lower rate and no raise under the step in the zone, checked by
      their own tests, before the upgrade (`borrower` v3.3.0, `fleet-borrower` `79cc8d2`, 2026-12-28).

## Out of scope

- Two bids of one owner raising each other.
- Returning the unused part of the request fee to a refused bid (about 0.72 GRAM each).
- The size of the request fee itself, and the loan's full-code storage budget.

## Money audit

Two runs on this spec on 2026-12-26, one to prove it correct and one to make it lose money, each with a re-check
after the fixes. They found the gas part of R too small, then 70,000 gas, and the upgrade rule missing. Both are
fixed above, and no finding is open. The code gets its own audits.

## Open questions

None. Decided by Behrang on 2026-12-26:

- **The minimum raise is 1 GRAM per million.** With 2, extending would cost twice as much and wars would take
  half the raises, but a borrower may have to skip a rate it would have paid, and the estimate shows no more
  seat fees from it.
- **Fresh wallets can still extend without raising.** Each new bid pays the full request fee and may start at
  any rate from the minimum. Holding the auction open this way takes about 16 wallets, 12 GRAM in fees and
  roughly 10,000 GRAM of collateral locked until the end, as it does today. It gains little, because the last
  bid must still beat the others' rates. Charging new bids for the minutes too was declined: the fee of a new
  bid would depend on the time, and every borrower's software reads it as fixed.
