# The loan auction ranks bids by seat fee

**Status:** implemented (2026-12-09; spec and code each audited twice: see the end)

## Problem

Borrowers compete today on `min_payment`, the amount they promise the pool per GRAM lent. The pool's
take is `max(min_payment, 97.25% of the reward)`, so a higher bid pays stakers more. The seat fee
(`docs/specs/2026-12-01-seat-fee.md`) is a flat amount per loan, set by the governor, that every
winner pays to Hipo's fee address. Nobody bids it, so it does not affect who wins.

Hipo wants the auction to sell seats: the borrower that offers Hipo the most wins the loans. The
pool's share should become one floor that is the same for every loan, set by the governor, instead
of a number borrowers bid against each other.

## In plain terms

Each round Hipo lends its pool to a few validators. Today they win by promising stakers the most per
GRAM borrowed. After this change they win by offering Hipo the highest seat fee per GRAM borrowed.

A bid now says three things: how much the borrower wants to borrow, how much seat fee it pays for
that amount, and its stake cap. The treasury ranks bids by seat fee per GRAM, highest first. When
capital is left over and tops up the winners, the seat fee grows in proportion, so the borrower pays
the same rate on every GRAM it gets. The fee goes to Hipo's fee address, at the end of the round, as
it does today.

Stakers keep their reward share (97.25%) and get a guaranteed minimum per GRAM lent, the "pool
floor". The governor sets it, and it is the same for every loan. The floor exists for the case where
a validator is not elected or earns little. What changes for stakers: when borrowers compete, the
extra money now goes to Hipo, not to the pool. Stakers get the larger of the floor and their share of
the reward, whatever the bids are.

The governor also sets a minimum seat fee rate. A bid below it is refused. The flat 50 GRAM per loan
ends: the minimum becomes a rate (for example, 50 GRAM per million GRAM lent).

The treasury also makes sure each borrower's collateral can pay everything it owes on everything it
stakes: the pool floor, the seat fee, the burn floor and the largest possible punishment. A loan
whose collateral can't cover a larger top-up gets a smaller one, and the rest goes to the other
winners. Today a top-up can exceed what the collateral can pay.

Borrowers must switch to a new bid message. The old one is refused, and its collateral comes back at
once. At the upgrade, every bid already standing for the next round is refunded (the collateral, not
the request fee), and borrowers bid again. The upgrade refuses to run later than an hour before the
next round's bidding starts to close, so a multisig signature that comes late can't leave a round
unlent. Per your decision, the upgrade goes out without an
announcement. The public borrower and the integration docs are updated the same day.

The burn, the reward share, the soft close and the stake floors are unchanged.

The main risk is in the code that splits leftover capital and in the upgrade's refund step. A mistake
there could leave capital unlent for a round, or charge a borrower more than its collateral covers.
No staker funds are taken by the seat fee, which is charged after the pool and the burner. No
decisions are open (see Open questions).

## Definitions

**Concepts**

- *Seat fee bid* (`seat_fee` in the new message): the GRAM a borrower offers Hipo for its requested
  loan. Stored in the request's existing `seat_fee` slot, and scaled with the top-up at decide time.
- *Seat fee rate*: the bid divided by the loan. Bids are ranked by it.
- *Minimum seat rate*: the governor's floor on the rate. It is stored in `loan_config`'s `seat_fee`
  slot, which held the flat fee until now. Naming trap: the slot keeps the name `seat_fee` in
  storage, but from this release it holds a rate.
- *Pool floor rate*: what every loan owes the pool, at least, per GRAM lent. It is stored in the
  24 bits of `auction_floors` that held `min_efficiency`. The request's `min_payment` slot now holds
  this floor applied to the loan, not a bid.
- *Lent*: loan plus top-up (`loan_amount + accrue_amount`). The borrower's collateral is not lent.
- *Top-up*: the existing accrual of leftover capital (`accrue_amount`), water-filled across the
  winners.
- *Fee-change window*: as defined in `docs/specs/2026-12-02-explicit-seat-fee.md`, the hours when no
  normal bid can land for the open round.

**Formula parameters**

| Symbol | Meaning | Unit | Rounding / range |
|---|---|---|---|
| L | requested loan (`loan_amount`) | nanoGRAM | > 0 |
| A | top-up (`accrue_amount`) | nanoGRAM | ≥ 0, from the water-fill |
| S | collateral (`stake_amount`) | nanoGRAM | ≥ 0 |
| F | seat fee bid for L | nanoGRAM | coins |
| r_min | minimum seat rate | nanoGRAM per GRAM lent | 0 ≤ r_min ≤ `fee::max_seat_rate` (1,000,000) |
| r_pool | pool floor rate | nanoGRAM per GRAM lent | 0 ≤ r_pool < 2^24 |
| m | pool floor for L | nanoGRAM | rounded up |
| m′, F′ | m and F scaled to L + A | nanoGRAM | rounded down (as `min_payment` is today) |
| b | burn floor: `fee::min_burn` when the request's `borrower_fee` > 0, else 0 | nanoGRAM | exact |
| φ, f | flat fine and proportional fine from config 40, as `max_recommended_punishment_for_validator_misbehaviour` computes them before its last line | nanoGRAM, and 1/2^32 | exact |
| P(T) | max punishment of a stake T: `min(T, φ + floor(T × f / 2^32))` | nanoGRAM | rounded down |
| K | rate part of the sort key | 2^-48 per nanoGRAM | rounded down, < 2^40 |
| T_c | the most this loan may have lent while collateral covers what it owes | nanoGRAM | rounded down |

**Formulas**

1. Minimum (normal bids only): `F × 10^9 ≥ r_min × L`, compared exactly.
2. Rate cap: `F × 2^48 < 2^40 × L`, i.e. a rate below 1/256 per GRAM. Above it is refused, for
   normal bids and shrinks alike, so K never saturates and two different rates can't tie at the cap.
3. Pool floor: `m = ceil(r_pool × L / 10^9)`. A shrink keeps the rate of the request it replaces:
   `m = ceil(old_m × L / old_L)`.
4. Request check (as today, with m and F): `S ≥ m + b + F + P(L + S)`.
5. Sort key, 120 bits: `K = floor(F × 2^48 / L)` in the top 40 bits, then
   `2^80 − max(1, L >> 40)` in the low 80 (unchanged: the smaller loan wins a tie, then the lower
   address). The reward share leaves the key, since it is the same for every request.
6. Collateral room: with `N = (S − b − φ) × 2^32 − S × f` and `D = (m + F) × 2^32 + f × L`, checked
   in this order: `T_c = L` when N ≤ 0; no limit when D = 0; otherwise `T_c = floor(N × L / D)`.
   Room from collateral: `max(0, T_c − L)`. It follows from requiring
   `m′ + b + F′ + P(L + A + S) ≤ S` with m′, F′ and P bounded above by their exact values. The
   implementation caps T_c so no step overflows 257 bits. When config 40 is absent, the helper
   returns φ = 101 GRAM and f = 0, matching the flat fallback.
7. Top-up: room = min(room from the stake cap, room from collateral). The accrual key ranks on this
   room per GRAM of loan. The water-fill gives each loan min(its share, its room), with the room
   recomputed from the request and the current config 40, never read back from the key (config 40
   can change between two messages of a decide chain; a stale key can then leave some capital idle
   for that round, never short of coverage). After the clamp the exact check `S ≥ m′ + b + F′ + P(L + A + S)` is
   re-run; if it fails (config 40 rose since the bid), the loan gets A = 0, as today. This replaces
   today's decide check, which the clamp implies.
8. Scaling: `m′ = floor(m × (L + A) / L)`, `F′ = floor(F × (L + A) / L)`.
9. Settlement (unchanged code): the pool takes `min(max(m′, reward × (65535 − share) / 65535), reward + S)`,
   then the burner, then the seat fee `min(left, F′)`, then the borrower.

## Decision

1. **The bid is a seat fee for the requested loan.** A new op, `request_loan_v2`, carries
   `query_id, round_since, loan_amount, seat_fee, max_stake` and the `new_stake_msg` ref. It has no
   `min_payment`. Bids are ranked by `seat_fee / loan_amount` (formula 5). Rejected: a flat fee per
   seat (a request for a large loan at a slightly higher fee could take capital that would fund two
   seats); keeping `request_loan` with `min_payment` forced to 0 (old software that sends a flat fee
   would have it read with a new meaning).
2. **The old `request_loan` is refused** with `err::invalid_op`, and its collateral bounces. The
   handler is removed from the router. Old software fails loudly and loses nothing but gas.
3. **The fee is charged on what Hipo lends** (L + A), not on collateral, so extra collateral, which
   protects the pool, costs nothing.
4. **The fee goes to `seat_fee_recipient`**, Hipo's fee address, as today, last in the settlement
   order. Rejected: to the pool (Hipo would earn nothing from the auction); a split (another
   parameter and more settlement code).
5. **The pool gets a governor-set floor**: r_pool, the same for every request, snapshotted into each
   request as m (formula 3). It replaces the `min_efficiency` refusal. A loan the elector returns
   unelected still pays the pool m′.
6. **A minimum seat rate**, r_min, replaces the flat fee. A normal bid below it is refused with the
   new `err::seat_fee_too_low` (114). It changes only in the fee-change window, as the flat fee does
   now (err 113). `err::seat_fee_mismatch` (112) is no longer thrown: the bid is the fee.
7. **Collateral limits the top-up** (formulas 6 and 7). A bidder can't rank on a fee its collateral
   can't pay. What it can't take flows to the next loans in the same single water-fill pass, which
   stays exact because the key ranks on the combined room. If config 40 rose after the bid and even
   A = 0 no longer fits, the loan gets no top-up, as today.
8. **New governor ops for both changed units**: `set_seat_rate` (rate, recipient) replaces
   `set_seat_fee`, and `set_auction_floors_v2` (pool floor rate, `min_request_stake`,
   `stake_cap_floor`) replaces `set_auction_floors`. The old ops are refused. Reason: a multisig
   transaction built with the old units (for example `min_efficiency` 600, which would be read as a
   pool floor of 0.6 GRAM per million) fails instead of setting a wrong value.
9. **Soft close and shrinks** keep their rules, with the seat fee in place of `min_payment`. A shrink
   may not enlarge the loan, lower the exact rate (`F × old_L ≥ old_F × L`), raise `max_stake`, or
   pass another request. It keeps the pool floor rate, reward share and burn rate of the request it
   replaces. It is not checked against r_min, so a minimum raised in the window can't refuse it.
   Normal bids in the last 15 minutes still extend the close. A max_validators eviction removes the
   lowest rate.
10. **At the upgrade, standing bids are refunded.** A migrator returns the collateral of every request
    in every open participation (`request_rejected`, as the eviction does), lowers
    `total_borrowers_stake` and `total_request_fees` the same way, and removes those participations.
    It throws, reverting the upgrade, in three cases:
    - a participation is `distributing`, so the upgrade can't land in the middle of a decide chain;
    - `now ≥ participate_since − auction::base_close_before − 1 h` for the round `get_times` names
      as next. Otherwise an upgrade signed late could land after `participate_since` (the open round
      would be refunded and nobody could bid again, leaving the round unlent) or after the base close
      (the first new bid would open a 15-minute window that locks out everyone slower). The multisig
      can execute whenever its last signer signs, so the guard is in the migrator, not only in the
      script;
    - the refunds would exceed 250 messages (the action list holds 255).
    Refunds are sent without `ignore_errors`, so a failed send fails the action phase and reverts the
    whole upgrade. `total_request_fees` is lowered by the request fee the old code charged (the
    constant of the live code, not a re-measured one). It writes the starting r_min (50,000) and r_pool
    (585,938).
    Loans already staked or recovering settle with the unchanged settlement code: their `min_payment`
    is the old bid and their `seat_fee` the old flat snapshot, which settle exactly as today.
11. **Getters append, never move.** `get_treasury_state` returns 0 at index 28 (`min_efficiency`) and
    31 (the flat fee), and appends 35 values in total: index 33 r_min, index 34 r_pool. An old reader
    sees "no floor, no fee" instead of misreading a rate. `get_loan_request` keeps its shape: value 1
    is the pool floor (m, then m′), value 10 the seat fee (F, then F′).
12. **Rollout without announcement** (your decision). Deploy right after a round starts, at the start
    of a bidding window and outside any decide chain. The public borrower release and
    `docs/integration.md` go out the same day. Outside borrowers miss rounds until they update.

## Changes

- `contracts/imports/constants.fc`: `op::request_loan_v2`, `op::set_seat_rate`,
  `op::set_auction_floors_v2` (crc32 of their TL-B), `err::seat_fee_too_low = 114`,
  `fee::max_seat_rate = 1000000`. `fee::max_seat_fee` goes.
- `contracts/imports/utils.fc`: `request_sort_key(seat_fee, loan_amount)` changes its body and
  parameters in place. No declaration is added or removed there, since that would renumber other
  contracts' code (the comment above `request_efficiency` in `treasury.fc`). New helpers, including
  the one returning (φ, f), go in `treasury.fc`.
- `contracts/treasury.fc`: `request_loan_v2` replaces `request_loan` in the router.
  `decide_loan_requests` adds the collateral room, the combined accrual key and the scaling of F.
  `set_seat_rate` and `set_auction_floors_v2` replace the old setters; both change their rate only
  in the fee-change window. `request_efficiency` goes. `get_treasury_state` as in Decision 11. Settlement is
  unchanged.
- `contracts/schema.tlb`: the three new messages, the old ones marked retired.
- `wrappers/Treasury.ts`: senders for the three ops, getter fields 33 to 34, and the old-shape
  branch for the pre-upgrade getter (33 values).
- `wrappers/upgrade-code-test/`: migrator `seat_auction.fc` (Decision 10) and rollback migrator
  `strip_seat_auction.fc` (the same three guards; refund open requests; write the flat fee and
  `min_efficiency` back), each with its compile file.
- `scripts/`: `requestLoan.ts`, `setSeatFee.ts` → `setSeatRate.ts`, `setAuctionFloors.ts`,
  `showState.ts` (rates, the floor, request rates). The two setter scripts show every rate in GRAM per
  million lent and ask for it to be typed back, so a value in the old units (600 meaning efficiency)
  is caught before it is signed. `upgradeCode.ts` shows the migrator's time guard and when it opens.
- `docs/architecture.md` (Loan economics, the seat fee, floors, soft close), `docs/integration.md`
  (the new bid, errors 114 and `invalid_op`, collateral sizing), `scripts/upgrade_treasury.md`
  (rollout list), `graphs/` (request flow).
- `tests/`: a new `SeatAuction.spec.ts`, and updates to `SeatFee`, `StakeCap`, `SoftClose`,
  `RewardShare`, the floors tests, `Getters`, `MaxGas` and `MinGas`. Gas constants for
  `request_loan` and the decide step are re-measured.
- Outside this repo, before the deploy: `fleet-borrower` (new message, bids a seat rate, sizes
  collateral with m and F plus headroom for the top-up it wants: with config 40 at a flat 101 GRAM,
  each extra GRAM of collateral covers about 1 / (r_pool + rate) of top-up, about 1,500 GRAM at the
  starting values, so at `fleet_loan_fraction` 0.90 it needs about 300 GRAM of headroom per loan or
  part of the leftover sits idle; reads indices 33 and 34; sends bounceable), the public `borrower`, `sdk`, `mcp`, `gauge`
  (35 fields), `poker`, `website`, the explorer actions in `opentonapi`/`tongo` (the new op), the
  run-book, and the loan auction playbook page. DefiLlama adapters to be checked.

## Invariants

- The pool's take is `max(m′, share of the reward)`, bounded by reward + collateral: the same
  formula as today, with m′ from the governor's rate.
- Every stored request's collateral covers `m′ + b + F′ + P(L + A + S)` after the top-up, as long as
  config 40 has not risen since the bid. Today this holds only for the unscaled amounts.
- The seat fee is charged after the pool and the burner, so `treasury_reward`, `new_coins`, the
  exchange rate and the burn don't depend on it.
- No capital stays idle while an accepted loan has room under both its cap and its collateral.
- A borrower is never charged more than F′ = its bid rate × what it was lent.
- The sorted order is exactly the order of `F / L` down to 2^-48 per nanoGRAM, then the smaller loan,
  then the lower address. A shrink after the close passes nobody.
- No request in the old format is ever decided by the new code (the migrator refunds them all, and
  refuses to run mid-decide).
- The upgrade can't leave a round unlent: it lands only before the next round's base close, with an
  hour to spare.
- Deposits made between decide and settlement are priced with `pending_take`, which now sums m′ at
  the pool floor rate. At today's bids (600/601, about 587 GRAM per million) that is the same as now.
  The gap between that floor and the real take is the residual from the instant-mint fix that was
  deferred on 12-01. This spec neither widens it at today's bids nor closes it. It would widen against
  rounds where borrowers bid well above the floor, as in the price wars: an 850,000 GRAM loan bid at
  639 (about 624 GRAM per million) puts at most about 32 GRAM per settlement within reach of a
  depositor who times it. The pool floor rate is therefore also the governor's control over this gap:
  setting it to 0, or well under what loans actually pay, reopens the capture the 11-28 fix closed.
- Thin collateral can leave leftover capital idle for a round. Before this change every loan's top-up
  room was its stake cap room, which `stake_cap_floor` kept above zero. Now a borrower that posts
  collateral at the exact request edge gets no top-up at all, whatever its cap, and capital the other
  winners can't absorb waits for the next round (within `rounds_imbalance`). The requester accepted
  this on 2026-12-09: the alternative is a top-up the collateral can't pay for.

## Compatibility

- Storage layout: unchanged. The request keeps its slots (meanings in Definitions). `loan_config`
  keeps its fields, and the migrator rewrites two values.
- Messages: `request_loan`, `set_seat_fee` and `set_auction_floors` are refused after the upgrade.
  Three new ops are added.
- Getters: appended (Decision 11). The positional readers in `scripts/upgrade_treasury.md` are
  checked, and gauge's length check moves to 35.
- Rollback: `strip_seat_auction.fc` back to `b8a49e87`. It refunds open requests (their sort keys and
  meaning differ) and writes the flat fee and `min_efficiency` back. Staked loans settle under either
  code, since settlement is the same. Its guards keep it out while a participation is `distributing`,
  so if a fault in the new code leaves a round stuck there, the way out is a fix-forward upgrade. The
  requester accepted this limit on 2026-12-09.

## Acceptance criteria

All in `tests/SeatAuction.spec.ts` unless named.

- [x] Two bids for the same loan (L ≤ 281,474 GRAM, where 1 nanoGRAM moves K) with fees F and F + 1
      nanoGRAM: the higher one wins when only one fits. With equal rates the smaller loan wins, then
      the lower address. For larger loans, rates within 2^-48 per nanoGRAM tie (a band of about
      3.6 nanoGRAM on 1M GRAM).
- [x] Ranking is by rate: 100 GRAM on 2M loses to 60 GRAM on 1M when only one fits.
- [x] A bid at exactly r_min × L / 10^9 is accepted. One nanoGRAM less is refused with 114, and its
      collateral comes back. A bid at or above the rate cap is refused.
- [x] An old `request_loan` body, `set_seat_fee` and `set_auction_floors` are refused with
      `invalid_op` and change no state.
- [x] m is `ceil(r_pool × L / 10^9)`. A bid whose collateral covers `m + b + F + P(L + S)` exactly is
      accepted, and one nanoGRAM less is refused with 102.
- [x] After decide, every accrued request satisfies `S ≥ m′ + b + F′ + P(L + A + S)`. A fuzz test over
      random L, S, F, r_pool, caps and config 40 values checks this, along with no idle capital while
      a loan has room, total lent = what was available or every loan full, and agreement with a
      reference model of the water-fill.
- [x] A loan with thin collateral gets a smaller top-up, and the difference goes to the other winners.
- [x] At settlement the seat fee recipient receives F′ (or what is left, after a punishment), the pool
      receives as formula 9, and the burn is unchanged from today for the same inputs.
- [x] Shrink after the close: a lower exact rate, a larger loan, a raised cap, or passing another
      request is refused. A valid shrink keeps the pool floor rate and is accepted after r_min was
      raised in the window.
- [x] `set_seat_rate` changes the rate only in the fee-change window (113 outside), and refuses a rate
      above `fee::max_seat_rate`. A recipient-only change is allowed at any time.
- [x] `set_auction_floors_v2` changes the pool floor rate only in the fee-change window (113 outside);
      a change of `min_request_stake` or `stake_cap_floor` alone is allowed at any time, as today.
- [x] `get_treasury_state` has 35 values: 0 at 28 and 31, r_min at 33, r_pool at 34. The wrapper reads
      both the 33-value and the 35-value shapes (`tests/Getters.spec.ts`).
- [x] Migrator: with 100 standing requests across two open participations it refunds each exactly its
      collateral, lowers both counters by the right amounts, removes the participations, and fits the
      upgrade's gas. It reverts while a participation is `distributing`, at
      `participate_since − 4 h − 1 h` of the next round and later (accepted one second before), and
      when a refund send fails. A loan staked before the
      upgrade settles after it exactly as under the old code. A new bid after the upgrade creates the
      participation again (`tests/SeatAuctionUpgrade.spec.ts`).
- [x] Rollback migrator: back to `b8a49e87`, it refunds open requests, has the same three guards, and
      a loan staked under the new code settles under the old one.
- [x] Decide: the room is recomputed from current config 40; with config 40 raised between bid and
      decide, the loan gets A = 0 and its share flows to the others. A shrink above the rate cap is
      refused.
- [x] `MaxGas.spec.ts` and `MinGas.spec.ts` pass with the new paths and the gas constants they set.
- [x] `npm run check` passes (type-check, lint, all tests).

Checked on 2026-12-09: `npm run check` passed on the final tree (type-check, lint, 28 suites, 311 of 311
tests). Each criterion maps to a named test in `tests/SeatAuction.spec.ts` or
`tests/SeatAuctionUpgrade.spec.ts` (Getters, MaxGas and MinGas where named).

## Out of scope

- The reward share, `borrower_fee` and the burn, the governance fee.
- `min_request_stake`, `stake_cap_floor`, the soft-close timings.
- A flat seat price, a split of the fee with stakers, hidden (commit and reveal) bids.
- The changes in the outside repos themselves (listed under Changes, specced and reviewed there).

## Open questions

None. Decided at approval on 2026-12-09:

1. **Starting values written by the migrator:** pool floor 585,938 nanoGRAM per GRAM (586 GRAM per
   million lent, today's `min_efficiency` 600 converted) and minimum seat rate 50,000 nanoGRAM per
   GRAM (50 GRAM per million lent). The requester was unsure about the 50 and took it as a start; the
   governor can change it in any fee-change window.
2. **The pool floor rate changes only in the fee-change window**, like the seat rate (err 113
   outside it). A raise while bids are open would make bids in flight fail the collateral check.

## Audit

Audited twice on 2026-12-09, before review. The prove-correct run found nothing blocking: formulas 6
to 8, the water-fill, settlement, units, the migrator's accounting and the shrink rules hold
(400,000-case and 20,000-round fuzz runs). The lose-money run found that the migrator had no time
guard, so an upgrade signed late could leave a round unlent; the guard is now in Decision 10. It also
flagged the instant-mint residual under Invariants, which at today's bids is unchanged. Notes from
both are folded in: the order of the cases in formula 6, the rate cap on shrinks, the room recomputed
in decide, the exact re-check, the rollback guards, refunds without `ignore_errors`, the old request
fee constant, the unit check in the setter scripts, fleet-borrower's headroom, and the tie band in
the first criterion. Each run then re-checked its own findings against the edited spec: both
closed, no new loss path, verdict safe at the spec level. The code diff gets its own two audits.

The code was reviewed on 2026-12-09 with two code reviews (invariants; storage and upgrade) and two
money audits (prove it correct; make it lose money). Neither audit found a loss path. The upgrade
review found that the script's dry run could never pass (sandbox config and a 100 GRAM balance), and
then that the fixed dry run would accept a migrator that refunds bids but leaves them standing. Both
are fixed: the dry run now uses the live config, time and balance, matches each refund to a standing
bid for exactly its collateral, refuses a bounceable refund, requires `total_borrowers_stake` to fall
by exactly the refunds and every bid to be refunded when the getter shape changes, and pins the
starting rates, so an upgrade sent without the migrator fails. Re-checks closed both. Departures from
the text above: the rate cap refuses with 109 (`err::invalid_parameters`), and `set_seat_rate` carries
the rate as a uint32. The thin-collateral idle capital (Invariants) and the rollback's limit
(Compatibility) were accepted by the requester.
