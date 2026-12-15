# Loan size limits and a tail fill

**Status:** approved

Amended by docs/specs/2026-12-14-close-ends-revisions-and-halter-min-loan.md: nothing lands after the close, so the shrink and its checks are removed, and the halter may raise the minimum loan.

Replaces `2026-12-12-oversized-bid-partial-fill.md` (approved earlier on 2026-12-12, then simplified
at the owner's request the same day). Amends `2026-12-12-leftover-top-up-share-only.md`.

## Problem

Two problems, one cause: the treasury has no sensible bounds on a bid's size.

- Idris's report (2026-12-11, confirmed): `request_loan_v2` puts no cap on `loan_amount`. Up to 100
  decoy bids larger than the pool can lend, at a high seat rate, evict every real bid; at decide each
  is too big, so it is refunded, and the round lends nothing. It costs the attacker about 72.5 GRAM
  of request fees, and it can be repeated every round.
- The three specs written on 2026-12-12 grew rules to handle odd sizes: a partial fill with a cap and
  an idle remainder, dust fills on large collateral, a stake cap read four ways, a `max_factor`
  check at decide, and an exact collateral bound for the top-up. The owner asked for a simpler
  design: a minimum and a maximum that the governor reviews monthly.

## In plain terms

The governor sets one number, the minimum loan. Every bid must ask for at least that much. The
maximum follows from it: no borrower may stake more than the network's own limit allows next to
a validator of the minimum size, which is 4.5 times the minimum on mainnet (config 17). The
elector uses the same rule: it elects at most 4.5 times the smallest elected stake. So the governor
keeps the minimum close to the smallest stake the network would elect, counting a newcomer joining
the set (about 673k today), and the maximum follows the network without a second setting.

Starting value: minimum 680,000 GRAM of loan (the value already stored), so at most 3,060,000 GRAM
of stake (loan plus collateral) per borrower. Live bids are 850k to 1.14M in small rounds and about
2.72M in big ones, so none changes.

At decide, bids are lent whole in rank order while they fit. The first bid that no longer fits gets
what is left of the round, if that is at least the minimum (a "tail fill"); its pool floor and seat
fee shrink in proportion. That closes Idris's attack: decoys can't be larger than the maximum, so
they fit and must pay, and a round that shrank below the maximum is still lent to the top bid.

- **Stakers:** the attack goes from free to costly: about 2,380 to 2,850 GRAM for the attacker in a
  small round, with stakers about 180 to 580 GRAM short of an honest round. Up to one minimum (680k)
  can idle in a round when what is left after a bid is under the minimum and no winner has top-up
  room. A borrower can arrange that on purpose more cheaply: bid a whole stake at the maximum, then
  queue unstakes (about 406k from today's small round) until the remainder falls under the minimum.
  Stakers then lose about 428 GRAM a round for about 138 of extra cost to the borrower plus the yield
  it gives up on the unstaked hGRAM, about 1% of the pool a year if done every small round. The live code has the same remainder; the owner accepted it on 2026-12-12, and the
  per-round reports watch for it.
- **Borrowers:** a validator smaller than the minimum can't borrow, and one that wants more than the
  maximum must split across validators. A bid must sign the network's full `max_factor`. A bid can
  be lent less than it asked, but never less than the minimum.
- **Integrators:** no new field, message or getter value. The getter's `min_request_stake` value now
  means the minimum loan, and its `stake_cap_floor` value is retired (it returns the stored bits:
  2,500,000 until the first setter call, then 0).
- **Governor:** one number, reviewed monthly (practice, not a contract lock), with a gauge alert when
  the lowest stake a newcomer could be elected with moves away from it (above it, or more than a few
  percent below).

The main risk is a minimum that drifts away from the smallest stake the network would elect (E).
Set too far above E, a newcomer joining between E and the minimum lowers the elector's limit under
the maximum, and the excess of a big stake earns nothing for a round. At 680k against E = 673k today
that is about 31k of excess, at most about 20 GRAM of share per stake at the maximum, and only if
such a newcomer joins. Set below E, a loan or tail fill whose stake lands between the minimum and E
is not elected, and its borrower pays its floor and seat fee (about 425 GRAM) for nothing; a tail
fill's size is set by decide, so the borrower can't avoid it, and anyone can steer the remainder
there with a deposit or an unstake. At 680k that window does not exist today. The gauge alert and
the monthly review keep the minimum at or a little above E.

No decisions are open (see Open questions).

## Definitions

**Concepts**

- *Minimum loan* (L_min): the governor's floor on a bid's `loan_amount`. Stored in the 32 bits of
  `auction_floors` that held `min_request_stake` (whole GRAM). Naming trap: the slot and the getter
  keep the name `min_request_stake`, but from this release it bounds the loan alone, not loan +
  collateral.
- *Stake ceiling* (T): the most a borrower may stake, loan + collateral, and the cap on its
  top-up. Not stored: computed from L_min and config 17.
- *Retired slot*: the 32 bits of `auction_floors` that held `stake_cap_floor`. Kept in the layout,
  always 0, never read.
- *Tail fill*: lending the first bid that does not fit whole the rest of the round instead of
  refunding it.

**Formula parameters**

| Symbol | Meaning | Unit | Rounding / range |
|---|---|---|---|
| L | a bid's `loan_amount` | nanoGRAM | ≥ L_min × 10^9 |
| S | a bid's collateral | nanoGRAM | as today |
| L_min | the minimum loan | whole GRAM | uint32, > 0 |
| φ_17 | config 17's `max_stake_factor` | 1/65536 | 294912 (4.5) on mainnet |
| M_17 | config 17's `max_stake` | nanoGRAM | 10M GRAM on mainnet |
| s_17 | config 17's `min_stake` | nanoGRAM | 300k GRAM on mainnet |
| T | min(floor(L_min × 10^9 × φ_17 / 65536), M_17) | nanoGRAM | floor |
| V | decide's `available` when it reaches a bid | nanoGRAM | ≥ 0 |
| L′ | a tail fill's loan | nanoGRAM | = V, > 0 |
| m, F | the bid's stored pool floor and seat fee | nanoGRAM | as stored |
| m′ | ceil(m × L′ / L) | nanoGRAM | ceil, the pool's favour |
| F′ | floor(F × L′ / L) | nanoGRAM | floor, at most 1 nanoGRAM under the bid rate |

## Decision

1. **The bid check** (`request_loan_v2`), in addition to today's checks:

       L ≥ L_min × 10^9
       L + S ≤ T
       the signed max_factor ≥ φ_17

   The old check `L + S ≥ min_request_stake × 10^9` is replaced by the first line. A non-zero
   `max_stake` below T is raised to T (it was raised to `stake_cap_floor`); 0 still means no cap of
   the borrower's own. So a borrower can't take less top-up than T allows, as today with the stake
   cap floor. A shrink after the close is checked against the same three lines, and its non-zero
   `max_stake` is raised to T when the old `max_stake` is 0, else to min(T, the old `max_stake`):
   a T that rose since the bid can't refuse the shrink, and a shrink can't bring back a cap below T
   (audit 2026-12-12: two 1.75M loans shrunk to tight caps would otherwise idle about 644k for about
   158 GRAM). The
   `max_factor` rule moves here from decide (the leftover spec read it there): a stake signed with a
   lower factor is elected only in part, and the rest earns nothing for a round. All live bids sign
   294912.

2. **The tail fill** (`decide_loan_requests`, first loop). A bid with L ≤ V is lent whole, as
   today. The first bid with L > V is filled when

       V > 0   and   V ≥ L_min × 10^9   and   V + S ≥ s_17 + fee::new_stake_confirmation

   with L′ = V, m′ and F′ stored in place of L, m and F (the other fields unchanged), and the
   repacked request goes into `accepted`; V becomes 0. Otherwise it is refunded as today and the walk
   goes on: a smaller bid below may still fit whole, and the next bid with L > V is tested the same
   way. The test is comparisons only; m′, F′ and the repack happen only for a fill that passes. The
   signed max_factor was checked at the bid.

   A request whose L + S is above T at decide (one standing from before the upgrade, when the live
   code had no upper bound, or one placed before the governor or config 17 lowered T) is decided as
   usual: whole if it fits, else the tail fill, with no cap. It is not refunded, because a cut of
   L_min is visible on-chain before it lands (a multisig order, or a config proposal): an attacker
   could place decoys at the old T and have them all refunded free by the cut, and the round would
   lend nothing (audit 2026-12-12: stakers lose about 2,600 to 3,800 GRAM for about 72 GRAM of
   fees). Deciding it as usual makes it pay. Its stake can pass the elector's limit only if the
   smallest elected stake really fell that far; the pool still takes at least the floor on all of
   L′, so against a fully elected loan stakers lose at most min(the honest share on the excess, the
   share above the floor on L′): up to about 135 GRAM per loan at about 3M (audit 2026-12-12). A
   standing bid far above T gets the whole round as its fill and pays like the decoy attack (about
   −183 for stakers in a small round, −267 in a big one). It gets no top-up (its room is 0).

   A round has at most one tail fill. Capital idles only when every accepted loan took its full room
   (the leftover spec's water-fill places it otherwise): the remainder after the last whole loan is
   under L_min (at most 680k today), or a round with few bidders where A ≤ L or T binds every loan
   (V = 6.06M with one 1M bid idles about 4M, as today), or V < L_min to begin with.

3. **The ceiling** (owner, 2026-12-12): T = φ_17 × L_min, capped at config 17's `max_stake`. One
   number for the governor. It matches the elector's rule (it elects at most φ_17 × the smallest
   elected stake), so while L_min ≤ the smallest stake that ends up elected, no Hipo stake is past
   the elector's limit. With free slots in the set, a newcomer can join below today's smallest
   elected stake (elector simulation 2026-12-12, 372 validators: a newcomer at about 673k would be
   elected, cutting the limit to about 3.03M), so the
   governor compares L_min with the lowest stake a newcomer could be elected with (E), not with
   the smallest elected. L_min a little above E costs at most the share on a stake's excess over
   4.5 × E, and only if a newcomer joins in between (about 20 GRAM per stake at T at 680k); L_min
   below E lets a tail fill land on an unelectable stake (about 425 GRAM to an honest borrower,
   steerable by anyone after the close). So the governor keeps L_min at or a little above E. A Hipo stake never lowers that smallest stake below L_min itself, since
   L + S > L_min. T is read from config 17 in each message that uses it, so a network change to
   config 17 moves T at once. One residual: if a network vote raises φ_17 between a bid and decide, T
   and the top-up cap rise with it while the stake's signed max_factor does not, so a top-up can go
   past that stake's own limit for one round.

4. **The governor's setter.** `set_auction_floors_v2` keeps its op and layout: pool floor rate,
   L_min (in the `min_request_stake` field) and the retired field, which must be 0. It refuses
   L_min = 0 (a stored 0, possible only in a fresh deploy or a test, makes T = 0 and refuses every
   bid; owner, 2026-12-13), and a value whose T, with the config 17 of that message, is below
   s_17 + fee::new_stake_confirmation (a typo such as 750 would otherwise refuse every bid). The
   governor reviews L_min monthly against E (practice, owner 2026-12-12; the setter works at any
   time, so an urgent change is never blocked). Starting value: 680,000, the value already stored
   (owner, 2026-12-12; 750,000 was first chosen; 650,000 was tried and dropped after the last
   re-check, because fills between 650k and E = 673k could not be elected).

5. **Effect on the leftover spec** (amended in place): its cap C becomes min(`max_stake` if
   non-zero, T), replacing `stake_cap_floor`; its `max_factor` rule at decide is dropped (checked at
   the bid); its collateral room becomes all-or-nothing at the loan's top-up limit, replacing the
   exact N′ bound. A ≤ L stays.

**Rejected:**

- *A maximum on the loan alone.* Collateral could still push a stake past the elector's limit, so a
  second cap would remain.
- *A separately set maximum* (for example 3.0M). Two numbers to keep in step with elections; the
  owner chose T = φ_17 × L_min.
- *A contract time lock on the setter* ("monthly" as a rule). It would block an urgent cut.
- *Refusing the tail instead of filling it.* Whenever V < T (late unstakes, a stale L_min), every
  decoy would be refused and the free attack would be back.
- *The partial fill with a cap and the dust-fill disclosure* (`2026-12-12-oversized-bid-partial-fill.md`).
  Replaced: L_min removes dust fills, T removes the need for a fill cap.
- *Filling below L_min* (down to config 17's 300k). Closes most of the idle remainder, but brings
  back fills that may not be elected, where an honest borrower pays its floor and seat fee for
  nothing. The owner chose to accept the remainder (2026-12-12).
- *Dropping A ≤ L.* L_min removes tiny loans, but without A ≤ L a 680k loan could take a 2.3M
  top-up, and its exposure to a future proportional fine would be about 3.4 times the loan's own,
  against the owner's rule that no top-up may endanger stakers.

**The attack again** (today's figures: L_min 680k, T 3.06M, rounds V = 4.144M and 6.057M, decoy rate
100 per 1M, r_pool 585,938, b_min 1, punishment 101 flat, request fee 0.725; audit 2026-12-12):

- Decoys at L + S = T. In the small round decoy 1 is lent whole (about 3.058M); the remainder,
  about 1.086M, is at least L_min, so decoy 2 gets a tail fill; the rest are refunded. If both
  stakes fail, the collateral pays m′ + b_min + F′ on 4.144M: about 2,846 GRAM with two request fees
  (2,917 with 100). Stakers get the floor instead of an honest round's share: −183. Hipo gets about
  414 of seat fees. Big round: decoy 1 whole, decoy 2 filled with the rest, about 4,158 (4,229 with
  100 fees) and −267.
- Decoys shaped so the remainder lands just under L_min (two decoys at L + S = T, the second with
  L = L_min and extra collateral, which comes back; in the small round 2,784,227 then 680,000, since
  a remainder of exactly L_min would be filled): small round, 3.464M lent, just under 680k idle, the
  attacker pays about 2,380, stakers −581; big round, 3,692 and −665. This is the worst case where
  the stakes fail.
- A real borrower at L + S = T at the top rate (no top-up room) with unstakes queued until the
  remainder falls under L_min (V between about 3.058M and 3.738M; about 406k of unstakes from
  today's small round): up to 680k idles while every stake is elected. Stakers lose about 428 a
  round; the borrower's extra cost is its seat fee on T less its net share, about 138, plus the
  yield it gives up on the unstaked hGRAM. Owner accepted (2026-12-12).
- A round below T: decoy 1 gets the whole round as a tail fill, so it still pays.
- Below L_min nothing is lent, as today. At today's round sizes the attacker pays more than stakers
  lose in every variant where the stakes fail.

## Changes

- `contracts/treasury.fc`
  - `request_loan_v2`: the three checks of Decision 1, T from config 17, the `max_stake` raise to T,
    and the shrink checks.
  - `decide_loan_requests`, first loop: the tail fill (reads config 17 once per message).
  - The leftover spec's top-up room with T (see that spec).
  - `set_auction_floors_v2`: the retired field must be 0, L_min > 0, T ≥ s_17 + 1 GRAM.
  - Comments on the bid check, eviction and decide.
- `wrappers/Treasury.ts`, `scripts/` (the floors setter script: the second value is L_min, the
  third must be 0), `docs/architecture.md`, `docs/integration.md` (minimum loan, stake ceiling,
  max_factor, tail fill), `graphs/`.
- `tests/`: `tests/LoanSizeLimits.spec.ts`; the floors tests updated for the new meanings;
  `MaxGas.spec.ts` and `MinGas.spec.ts` re-measured.
- Outside this repo, before or with the upgrade: fleet-borrower (size bids within T, minimum L,
    sign max_factor 294912, accept a smaller tail fill), the public borrower, gauge (alert when the
  lowest stake a newcomer could be elected with is under L_min; the getter field meanings), poker,
  sdk, mcp, the website's floors text, the playbook page, and the rollback section of
  `scripts/upgrade_treasury.md` (after a rollback to 7cc86109, set `stake_cap_floor` back to
  2,500,000, since the live code reads the retired 0 as no cap floor).

## Invariants

- Every bid lent satisfies L_min × 10^9 ≤ L′ ≤ L and L + S ≤ T, at the L_min and T in force at its
  bid (a later cut of T does not refund it).
- Every accepted loan's collateral covers its stored m′ + b_min + F′ + P(L′ + S), and with the
  leftover spec the exact check after its top-up.
- No top-up takes a stake past min(`max_stake` if non-zero, T).
- A borrower never pays more than its bid rate on what it was lent; the pool floor on a fill is at
  least r_f × L′.
- Decide never lends more than `available`. A round has at most one tail fill. Idle capital after
  decide is 0 unless every accepted loan took its full room (none accepted counts).
- While L_min ≤ the smallest stake that ends up elected, and φ_17 has not risen since the bid, no
  Hipo stake is past the elector's limit.

## Compatibility

- **Stored layout.** No new field. `auction_floors` keeps uint24 + uint32 + uint32; the second
  uint32 is retired. The live value 680,000 in `min_request_stake` becomes L_min = 680,000 at the
  upgrade (T = 3.06M); the live 2,500,000 in `stake_cap_floor` is ignored and cleared by the first
  setter call.
- **Requests standing at the upgrade.** Not re-checked: they are decided under the new decide rules
  (whole if they fit, else the tail fill, uncapped), and one with L + S above T gets no top-up.
- **Getters.** Same shape. `get_treasury_state`'s `min_request_stake` value means L_min, its
  `stake_cap_floor` value reads 0 after the first setter call; consumers that show them change
  their labels.
- **Rollout.** In the one treasury upgrade with the deposit pricing and leftover fixes; the governor
  sends `set_auction_floors_v2` with L_min = 680,000 and the retired field 0 right after the upgrade,
  in a second multisig order once the new code hash is confirmed (owner, 2026-12-13: the old code would
  read the 0 as no cap floor if the upgrade were refused; the live L_min is already 680,000). Bidders learn of it through
  `docs/integration.md` (owner, 2026-12-12: docs only). Before signing, check that the lowest stake a
  newcomer could be elected with is still within a few percent under 680,000 (673k on 2026-12-12)
  and not above it, and look for standing requests with L + S above 3.06M (they are lent as usual, possibly past the elector's limit, at the pool floor at least).
  Requests accepted by the live code were never checked for the signed `max_factor`, and decide no
  longer reads it, so a low-factor one could take a top-up the elector hands back unearned (audit
  2026-12-12: about 630 GRAM per 1M of top-up). They all belong to the upgrade round. So the same
  multisig order sets f_g = 2^32 − 1 (top-ups off) right after the upgrade, whatever a check finds,
  and nothing races the last signer against `participate_since`; the governor sets f_g back to 0
  once the upgrade round has left `distributing` (not mid-chain). The cost is the upgrade round's
  leftover idling for one round (about 11.8k in the first seat-mode round).

## Acceptance criteria

All in `tests/LoanSizeLimits.spec.ts` unless named.

- [ ] A bid with L < L_min × 10^9 is refused; one at L_min is accepted.
- [ ] A bid with L + S > T is refused; one at T is accepted. T = floor(L_min × 10^9 × φ_17 / 65536),
      capped at config 17's `max_stake`, with a test config 17 that changes φ_17.
- [ ] A bid signing max_factor below φ_17 is refused; at φ_17 it is accepted.
- [ ] A non-zero `max_stake` below T is stored as T; 0 is stored as 0.
- [ ] A shrink after the close is held to the same three checks; with T raised since the bid, a
      shrink that keeps its `max_stake` is accepted and stores min(T, the old `max_stake`); a bid
      placed with `max_stake` 0 and shrunk to a non-zero cap below T stores T.
- [ ] Idris's attack: 100 decoys at L + S = T evict every real bid; decoy 1 is lent whole, decoy 2
      gets a tail fill of the remainder at m′ and F′, the rest are refunded. Σ(L′ + A) sent equals
      `available` to the nanoGRAM, and stakes are sent with the stored L′.
- [ ] A tail fill stores L′ = V, m′ = ceil(m × L′ / L), F′ = floor(F × L′ / L), other fields
      unchanged, checked to the nanoGRAM with L′ / L not a whole fraction.
- [ ] A remainder under L_min is not filled: the bid is refunded, the walk goes on and a smaller bid
      that fits is lent whole; with every accepted loan at its limit the remainder idles.
- [ ] A round with V < T: the top bid gets the whole round as a tail fill.
- [ ] With a test config 17 whose `min_stake` is above L_min: a bid with L > V whose V + S is under
      s_17 + 1 GRAM is refunded, and the next bid with L > V that passes gets the fill.
- [ ] A request with L + S > T at decide (T lowered after the bid by the setter, and a live-code
      fixture request with L = 5M) is lent whole when it fits and gets the tail fill otherwise, with
      no top-up; 100 decoys at the old T after a cut of L_min are not refunded (decoy 1 is lent).
- [ ] A filled loan whose stake the elector rejects pays m′ + b_min + F′ from collateral, and its L′
      comes back in full. A punished fill leaves no deficit.
- [ ] A decide chain split across messages with a tail fill as the last item before the continuation
      gives the same result as one message.
- [ ] `set_auction_floors_v2` refuses a non-zero retired field, L_min = 0, and L_min = 750 (T under
      s_17 + 1 GRAM), and stores the rest.
- [ ] A `loan_config` packed by the live code reads L_min = 680,000 and ignores the stored 2,500,000.
- [ ] A request standing at the upgrade (live 7cc86109 fixture) is decided under the new rules; one
      signing max_factor 65536 gets no top-up while f_g = 2^32 − 1, and is still lent L.
- [ ] `MaxGas.spec.ts` and `MinGas.spec.ts` stay green, and `npm run check` passes.

## Out of scope

- The deposit pricing fix (its own spec, same upgrade).
- Eviction, the soft close, the request fee, settlement.
- Idris's bounty (the owner decides it separately).

## Open questions

None. The owner decided on 2026-12-12: a minimum loan and a ceiling on loan + collateral; the
ceiling is config 17's `max_stake_factor` × the minimum; monthly review as practice, not a contract
rule. After the audit of the same day: the idle remainder of up to one minimum is accepted, with
corrected figures; the starting minimum is 680,000 with the tail fill (750,000 first; 650,000 tried
and dropped). A per-bid smallest-fill field was discussed and not chosen: at 680k no fill is
unelectable today, and the governor's review keeps it so. Chosen as recommended without asking: a tail
fill (needed to keep the attack closed), the `max_factor` check at the bid, the retired
`stake_cap_floor` slot, keeping A ≤ L, and deciding a request above a lowered T as usual.
