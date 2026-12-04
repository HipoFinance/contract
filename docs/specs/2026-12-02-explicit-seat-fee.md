# Seat fee stated in the loan request

**Status:** implemented (approved by Behrang, 2026-12-03; spec and diff each audited twice: safe)

## Problem

The seat fee release (`docs/specs/2026-12-01-seat-fee.md`, pushed as fe9f08d, not deployed) charges
each staked loan the fee in `loan_config`, snapshotted into the request when it lands. A borrower
never states the fee in its bid. So a borrower that does not know about the fee, or one that read it
before the governor changed it, learns about it in one of two unclear ways:

- its bid is refused for "insufficient funds" (exit 102), the same code as any other shortfall in
  collateral, with nothing pointing at the fee; or
- its bid has enough collateral to cover the fee by chance, is accepted, and the fee is taken at the
  end of the round, which the borrower only sees as a smaller `loan_result`.

## In plain terms

Today a borrower agrees to pay the seat fee without ever saying so. If it does not know the fee
exists, or the governor changes it, the borrower finds out late and indirectly: a bid refused for "not
enough funds", or a loan that returns less than expected.

This change makes the borrower write the seat fee into every bid. When the bid arrives, the treasury
compares that number with the fee it would charge. If they are the same, nothing else changes. If they
differ, the bid is refused at once with its own error code, "seat fee mismatch", and the collateral
comes back. A borrower that sees this code knows exactly what to fix: read the current fee and bid
again. No borrower is ever charged more than the fee it wrote in its own request.

A bid that leaves the number out counts as stating 0. While the fee is 0, which it is on the day of
the upgrade, old bids keep working as they do now, so no borrower has to change anything at once. Once
the governor raises the fee, any bid that does not state the new amount is refused with the new code
instead of the vague "insufficient funds".

One more rule comes with it, from the audits: the governor can change the fee only in the few hours
of each round when no auction is taking normal bids (after the close, before the next round opens).
Otherwise a change made just before a close would bounce every bid on its way, and a borrower might
not get back in before bidding ends, leaving part of the pool unlent for a round. The treasury refuses
a fee change at the wrong time, so this holds even when the multisig signs late.

This goes into the same release as the seat fee, before it is deployed, so there is one upgrade.
Stakers, the burn and the auction ranking are not affected. Three decisions are in Open questions.

## Definitions

**Concepts**

- *Stated seat fee*: the new `seat_fee:Coins` field at the end of `request_loan`, after `max_stake`.
  0 when the body has no bits left for it.
- *Expected seat fee*: the fee the treasury would store in this request: the config's `seat_fee` for a
  new bid or a revision before the close, the old request's snapshot for a shrink-only revision after
  the close (the seat fee spec, Decision 4). A request stored before the upgrade has a snapshot of 0.
- *Seat fee mismatch*: stated ≠ expected. Refused with the new `err::seat_fee_mismatch` (112).
- *Open round*: the round `get_times` names as `next_round_since`, the one bids are for.
- *Fee-change window*: the time when no normal (non-shrink) bid can land for the open round. It is
  open when any of these holds:
  - the open round has a participation that is no longer open (state ≠ open, the case
    `get_auction_close` reports as status 2): `request_loan` refuses every bid then;
  - the open round has an open participation and now ≥ max(participate_since − 4 h, S), S being its
    stored soft-close extension: from the close only shrinks land, and they state their snapshot;
  - the open round has no participation yet and now ≥ participate_since: until then a first bid can
    still land, since the soft close only applies to a round that has a participation.

  From the window's start until the round starts no normal bid can land, and the next round's bids
  all see the new fee. About 6.5 hours of every ~18.2-hour cycle when nobody extends the close, and
  never less than the 9,092 s between participate_since and the round's start, even when bidding wars
  push the close to participate_since; never shut for good (the extension never passes
  participate_since). This is the rule `get_auction_close` already follows, except that a round with
  no participation opens the window only at participate_since.

## Decision

1. **Message.** `request_loan` gains an optional trailing `seat_fee:Coins` after `max_stake`, before
   `end_parse`. Its ref (`new_stake_msg`) is unchanged; refs and bits are read apart, so the position
   of the ref does not move. When no bits remain after `max_stake`, the stated fee is 0.
2. **Check.** In `request_loan`, right after the shrink branch sets `seat_fee = old_seat_fee` (and
   before every collateral check, including the `stake + loan ≥ min_stake` one), the treasury runs
   `throw_unless(err::seat_fee_mismatch, stated == seat_fee)`. A bid with a wrong fee and too little
   collateral gets 112, the clearer code. (A wrong-round or wrong-workchain bid with a wrong fee also
   gets 112 instead of 201 or 103; harmless.) `request_loan` is bounceable: the collateral returns,
   minus gas, as with every refusal. The code 112 shows in the treasury's own transaction (its compute
   phase), not in the bounce body, which carries only 0xFFFFFFFF and the start of the original body.
   A bid sent non-bounceable and refused leaves its collateral on the treasury, as any refusal does
   today; the docs repeat that bids must be bounceable.
3. **Exact match** (Open question 1). Stated must equal expected. The stored fee is the expected one,
   so it equals the stated one. The charge at settlement is min(collateral left, stored), so a
   borrower is never charged more than it stated (less only when its collateral runs out).
4. **Fee changes only in the fee-change window.** `set_seat_fee` refuses, with the new
   `err::seat_fee_change_window` (113), a change of the fee's value outside the fee-change window
   (Definitions; its three cases come from the prove-correct re-check: a round with no participation
   takes first bids until participate_since, and a participation past open stores `stake_held_until` in
   the slot `request_loan` reads as S, so a plain copy of `request_loan`'s close would both open the
   window too early and shut it too long).
   A call that only changes the recipient, with the same fee, is allowed at any time. Reason (audit,
   lose-money run): without it, a change landing minutes before a close refuses every bid in flight
   with 112; a borrower with no standing request whose retry lands after the close gets 201 and is out
   of the round, and its share of the pool can stay unlent. With the window no normal bid can be in
   flight when the fee changes, and no revision can straddle a close with snapshot ≠ config, so the
   race that exact matching has at the close disappears too. The governor multisig may sign hours
   after the transaction is built, so the check is in the contract, not only in the script; a refused
   call bounces back to the governor.
5. **Old bodies** (corrected after the prove-correct audit, which enumerated every case on the TVM).
   - A body without the field states 0: accepted while the expected fee is 0, refused with 112 once it
     is not.
   - A body in the pre-stake-cap format (no `max_stake`) still fails at `load_coins` (exit 9).
   - A body in the pre-September format, with a 16-bit share where `max_stake` now goes, fails today
     for every share value. With the trailing field, 512 of the 65,536 share values parse:
     0x0100–0x01FF read as `max_stake` 0 (uncapped) and a stated fee of 0–255 nanoGRAM, and 0x1XY0 read
     as `max_stake` XY nanoGRAM (raised to the stake cap floor, 2.5M GRAM, when non-zero; uncapped when
     0) and a stated fee of 0. While the fee is 0 (or equal to the misread value) such a bid is
     accepted, at the protocol share instead of the share its old software meant, and possibly
     uncapped. `loan_amount` and `min_payment` are read correctly. The share the old software actually
     used, 1799 (0x0707), still fails. Every such sender has been refused (exit 9) since 2026-09-26,
     and once the fee is 256 nanoGRAM or more none of these bodies pass. The residual is put to a
     person in Open question 3. The comments and docs that say every old body is refused
     (`treasury.fc` around the max_stake parse, `schema.tlb` above `request_loan`, `integration.md`'s
     stake-cap note) are corrected to say "almost every".
6. **Getters.** `get_treasury_state` index 31 gives the config fee (it exists only from the
   seat fee release on; the live getter stops at 30). `get_loan_request` gives a request's snapshot,
   which a shrink after the close must state: appended as its tenth value (0 when not found or for a
   request stored before the release). Added 2026-12-04 before the deploy, after an external report
   found the getter dropped it while these docs pointed borrowers at it.

**Rejected**

- *Required field:* every current borrower (ours, the public borrower, D) would be refused from the
  upgrade on, while the fee is still 0, and borrowers cannot send the field early because the live
  code refuses it. Its parse is the same, so it would not remove the residual in Decision 5 either.
- *Keeping exit 102 and only documenting it:* the reason for this change is that 102 does not tell the
  borrower what is wrong.
- *The fee-change rule only as an operating rule or in the script:* a multisig transaction can execute
  long after it is built, so only the contract can hold the window.

## Changes

- `contracts/imports/constants.fc` — `err::seat_fee_mismatch = 112`, `err::seat_fee_change_window = 113`.
- `contracts/treasury.fc` — `request_loan`: read the optional field; the check right after the shrink
  branch. `set_seat_fee`: when the fee's value changes, refuse outside the fee-change window (its three
  cases, from `get_times` and the open round's participation). The old-format comments near the `max_stake` parse.
- `contracts/schema.tlb` — `request_loan` with the optional trailing `seat_fee:Coins`; the comment.
- `wrappers/Treasury.ts` — `sendRequestLoan` takes `seatFee?` and writes it when given.
- `scripts/setSeatFee.ts` — reads the open round's `get_auction_close` (status 2 counts as the window
  being open; no participation means it opens at participate_since) and, outside the window, says so
  and shows when it opens, before anything is sent. A borrower preparing a bid for the following round
  inside the window re-reads index 31 just before sending.
- `docs/integration.md` — the borrower note: state the fee; for a new bid or a revision before the
  close it is index 31, for a shrink after the close it is the request's snapshot from
  `get_loan_request`; send the field only when the expected fee is non-zero (that works on the live
  code, on this code and after a rollback, with no switch on the code hash); exit 112 and where to see
  it; bids must be bounceable; the fee only changes in the window. The stake-cap note's "always
  refused" is corrected.
- `docs/specs/2026-12-01-seat-fee.md` — a pointer to this amendment.
- `tests/SeatFee.spec.ts` — the cases below.
- Outside this repo, before the governor raises the fee above 0: `fleet-borrower` and the public
  `borrower` state the fee as above.

## Invariants

- Nothing about the pool's take, the burn, the ranking or settlement changes: the checks only refuse
  messages, and a refused message changes no state (the compute phase aborts, `save_data` never runs,
  and no `commit()` is on either path).
- A stored request's `seat_fee` always equals the fee its borrower stated; the charge never exceeds it.
- A shrink after the close cannot reprice a loan: it must state, and keeps, the old snapshot.
- No normal bid can be refused with 112 because of a fee change made while bids were open.

## Compatibility

- Same release as the seat fee; no migrator, no storage change.
- Borrowers: nothing to do while the fee is 0. Before the fee goes above 0, each borrower states it.
  A borrower that does not is refused with 112, collateral returned.
- Rollback: unchanged from the seat fee spec (StripSeatFee). The rolled-back code refuses bodies
  carrying the field; borrowers that send it only when the expected fee is non-zero need no change.

## Acceptance criteria

Checked 2026-12-03. `tests/SeatFee.spec.ts` 17/17 (after the code review's and the diff audits' test additions) and `tests/SeatFeeRollback.spec.ts` 3/3 pass;
the full check passes (type-check, lint, all 26 suites, 283 tests, run in band). Code review twice
(invariants, gas and bounce) and the diff audited twice: safe.

- [x] With fee 0: a body without the field and a body stating 0 are accepted; a body stating 1 nanoGRAM
      is refused with 112 ("should accept a body without the field while the fee is 0").
- [x] With fee F > 0: stating F is accepted and stored; leaving the field out, stating 0, F − 1 or F + 1
      is refused with 112 and nothing is stored ("should take only the stated fee ..."); every charging
      test states its fee and is charged it.
- [x] A bid stating the wrong fee and also short of collateral is refused with 112, not 102, against
      both collateral checks: the 300,000 GRAM bid short of collateral, and a 1 GRAM loan below
      min_stake (same test; the check sits before both). The one-nanoGRAM test keeps 102 for a right fee
      with short collateral.
- [x] A shrink-only revision after the close stating the old snapshot is accepted and keeps it; stating
      the current config (changed in the window) is refused with 112. A request stored before the
      upgrade settles with no fee ("should settle a request stored before the seat fee existed").
- [x] `set_seat_fee`: refused with 113 and unchanged before participate_since with no participation
      (at participate_since − 100, after the base close, while a first bid still lands: "should keep
      the fee-change window shut until participate_since while a round has no bids"), and while an
      open participation is before its close; succeeds after the close, at
      participate_since with no participation (the test helper), and once the round is past open
      whatever its close slot holds ("should open the fee-change window once the round is past open");
      refused between the base close and an extended close, taken at the extended close; a
      recipient-only change succeeds while bids are open. All three window cases and the extended close
      are mutation-checked: each fails a test when broken (code review and diff audits, 2026-12-03).
- [x] A refused revision leaves the standing request (loan, min_payment, stake, fee),
      `total_borrowers_stake` and `total_request_fees` as they were.
- [x] A pre-stake-cap body is refused (exit 9); a pre-September body with share 0x0707 is refused; one
      with share 0x0100 is accepted while the fee is 0 (the accepted residual) and refused with 112 once
      the fee is 256 nanoGRAM.
- [x] `MaxGas.spec.ts` and `MinGas.spec.ts` pass, and the seat fee "declared gas" test checks
      `request_loan` with the field present against `gas::request_loan` (the gas review measured the
      field at no extra gas); the full check passes: `npm run typecheck`, `npm run lint`, and
      `npx jest --runInBand`, 26 suites, 283 tests (2026-12-03).

## Out of scope

- The `fleet-borrower` and public `borrower` changes (their own repos, before the fee is raised).
- Any change to how the fee is charged, its recipient, or the getters.

## Open questions

None. Decided by Behrang, 2026-12-03, as recommended:

1. **Exact match.**
2. **Optional field**, a missing field read as 0.
3. **The old-format residual is accepted** (Decision 5): no separate op code.
