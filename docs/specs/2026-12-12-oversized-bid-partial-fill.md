# Oversized bids get a partial fill

**Status:** superseded on 2026-12-12 by `2026-12-12-loan-size-limits.md` (approved earlier the same day, then replaced at the owner's request before any code)

## Problem

`request_loan_v2` puts no cap on `loan_amount`. On 2026-12-11 Idris reported, and we confirmed from
the code, that a bidder can send up to the request limit (the lesser of config 16's max validators
and 100) of bids whose loans are larger than the pool can lend, at a high seat rate. They take the
top ranks. Once the book is full, each new bid evicts the lowest one (treasury.fc ~1099), so every
real bid is pushed out and refunded. At decide each decoy is larger than `available`, so it is
rejected and refunded in full (treasury.fc ~1327). The round lends nothing.

The attacker pays only the request fees, about 72.5 GRAM for 100 bids, plus collateral locked for a
few hours (about 295k GRAM for 100 decoys sized just above a 4.14M round at a rate of 100 per 1M).
Stakers lose one round of reward and Hipo one round of seat fees, and it can be repeated every
round. No principal is at risk. The behaviour dates from 2023/24 (eviction 8acf49f, the reject at
decide a7d166a).

## In plain terms

Today a bid that asks for more than the pool has left is simply refunded at decide. That is what
makes the attack free: the decoys win the ranking, push the real bids out, and then cost nothing
because they are all refunded.

After this change, a winning bid that is too big gets what is left instead of nothing. Its loan is
cut down to the pool's remaining capital (and to a stake the elector surely elects), and its pool
floor and seat fee shrink in proportion. Nothing else about the bid changes: the collateral it
posted already covers everything it owes on the bigger loan, so it covers the smaller one too.

So a decoy can no longer win for free. To push the real bids out, an attacker has to take the
round's capital itself and pay at least the pool floor plus its own (winning) seat rate on every
GRAM. If it then makes its stake fail on purpose, its collateral pays the pool floor, as every
rejected stake has since 2023. At today's round sizes (4.1M to 6.1M) that costs it at least about
2,400 GRAM (about 2,914 at today's small round); stakers get up to about 665 GRAM less than an honest
round would pay (about 182 at today's small round), and Hipo gets seat fees above every rival's
rate. Only in a very small round (under about 1.3M) can the attacker pay less than stakers lose.

- **Stakers:** the attack goes from free to costly, and a round it hits still pays at least the
  pool floor on the capital it lends.
- **Borrowers:** an honest bid that the pool shrank under (late unstakes) now gets a smaller loan
  instead of a refund, and pays its floor and seat fee only on what it got. A decided loan can be
  smaller than the bid, down to 1 nanoGRAM: a borrower with large collateral can end up staking its
  own collateral through Hipo on a tiny loan, and the pool then takes its share of the reward on
  all of it. `docs/integration.md` says so, and advises sizing collateral to the loan (owner,
  2026-12-12: disclose it, no rule; docs only, no direct notice).
- **Integrators:** no new field, message or getter value. The stored `loan_amount`, `min_payment`
  and `seat_fee` of a partially filled request hold the filled amounts.

The main risk is in decide's first loop. A mistake there could lend a loan whose collateral does
not cover what it owes, or leave the round unlent. Settlement does not change. A fill capped at the
stake cap floor can leave a remainder that no later bid can be filled with (under the 680k minimum
stake), and it sits idle when no accepted loan has top-up room left, up to about 677k in a round
with other bids (the owner accepted this on 2026-12-12).

No decisions are open (see Open questions).

## Definitions

**Concepts**

- *Oversized bid*: an accepted-rank bid whose `loan_amount` is larger than decide's `available` when
  decide reaches it.
- *Partial fill*: accepting an oversized bid at a smaller loan L′ instead of rejecting it.
- *Filled amounts*: L′, and the pool floor and seat fee scaled to it, m′ and F′, stored in the request
  in place of L, m and F. (Naming: in the leftover spec m and F are the stored values on the loan;
  for a filled request those are m′ and F′.)

**Formula parameters**

| Symbol | Meaning | Unit | Rounding / range |
|---|---|---|---|
| L | the bid's `loan_amount` | nanoGRAM | > 0, as stored by `request_loan_v2` |
| S | the bid's collateral (`stake_amount`) | nanoGRAM | as stored |
| m | the bid's stored `min_payment`, the pool floor on L | nanoGRAM | as stored (ceil) |
| F | the bid's stored `seat_fee` | nanoGRAM | as stored |
| V | decide's `available` when it reaches the bid | nanoGRAM | ≥ 0 |
| Z | `stake_cap_floor × 10^9` | nanoGRAM | 0 when off |
| C_f | the most total stake a fill may reach | nanoGRAM | Z when Z ≥ Q; else none |
| Q | the smallest stake a fill may have: max(`min_request_stake × 10^9`, config 17 `min_stake` + `fee::new_stake_confirmation`) | nanoGRAM | exact |
| L′ | the filled loan | nanoGRAM | V, then min(V, C_f − S) when C_f is set |
| m′ | the pool floor on L′: ceil(m × L′ / L) | nanoGRAM | ceil, the pool's favour, as the shrink at treasury.fc ~1013 |
| F′ | the seat fee on L′: floor(F × L′ / L) | nanoGRAM | floor, at most 1 nanoGRAM under the bid rate |

## Decision

1. **Partial fill at decide.** In `decide_loan_requests`' first loop, a bid with L ≤ V is accepted
   whole, as today, even when L + S is past Z. A bid with L > V is filled:

       L′ = V
       L′ = min(L′, C_f − S)          when C_f is set
       accept the fill when L′ > 0 and L′ + S ≥ Q
       then m′ = ceil(m × L′ / L)
            F′ = floor(F × L′ / L)

   The test uses only comparisons; m′, F′ and the repacked request are built only for a fill that
   passes it, because once V is small every oversized bid below runs the test. The signed
   max_factor is not part of the test (that would let a decoy dodge its fill); the leftover spec's
   max_factor rule only keeps the top-up away from such a loan.

   An accepted fill stores L′, m′ and F′ in the request (the other fields unchanged) and puts the
   repacked request, not the original, into `accepted`; it takes L′ from `available`, adds L′ to
   `allocated`, and gets its accrual key and room from L′. A fill that fails the test is rejected
   and refunded as today, and the walk goes on, so smaller bids below it can still be filled.

   A fill fails when L′ ≤ 0 (S ≥ C_f: the floor was lowered after the bid, or the bid's own stake is
   past it), or when L′ + S < Q (V is nearly spent). After a capped fill the remainder
   r = V − (Z − S) goes on; if 0 < r and every later bid needs more than r to reach Q, those bids
   are refunded and r goes to the water-fill. The capped fill is at its cap (no top-up room), so r
   stays on the treasury for the round unless a loan accepted whole earlier still has room. When a
   later bid failed Q, r is under that bid's Q − S (about 677k today). With no later bid at all, r
   can be larger (one decoy at V = 4.14M leaves 1,642,949), which is still better than today, when
   the whole round would idle.

2. **The cap is the stake cap floor** (owner, 2026-12-12). A fill never takes the stake past Z, the
   governor's estimate of a stake the elector surely elects; the rest of `available` goes on to the
   next bids. So a round has at most about ⌈V / Z⌉ fills (2 in a small round, 3 in a big one).
   When Z < Q (including Z = 0) a fill is not capped: a cap below Q would make every capped fill fail
   the Q test and bring the free attack back. An uncapped fill can go past the elector's limit; the
   pool still collects m′ on all of L′, and the excess earns nothing for the round. The borrower's
   own `max_stake` never caps a fill: `request_loan_v2` refuses `max_stake < L + S`, so
   `max_stake − S ≥ L > L′`.

3. **The seat fee is scaled to the fill** (owner, 2026-12-12), rounded down, and the pool floor
   rounded up. An honest bid that `available` shrank under pays its own rates on what it got.

4. **No new field** (owner, 2026-12-12). The original L is not stored. Readers see the filled
   amounts in `get_loan_request`, `log_loan` and the participation records.

5. **No other rule.** Eviction stays as it is: once a fill cannot be dodged, evicting the real bids
   only means outbidding them for real. No minimum fill fraction and no borrower-set minimum: either
   lets a decoy set L far above V (or its minimum to L) so the fill fails, and the attack is back.

**Why the collateral needs no new check.** At the bid, `request_loan_v2` checked
S ≥ m + b_min + F + P(L + S). For L′ < L each term is the same or smaller: m′ ≤ m, F′ ≤ F, and P is
non-decreasing in the stake. The leftover spec's exact check at decide then covers any top-up with
L′ in place of L. The borrower's signed `new_stake_msg` does not sign the amount
(`check_new_stake_msg`), so it stays valid for L′.

**Rejected:**

- *A cap at bid time* (refuse L above an estimate of the lendable amount). `available` is fixed
  only in `distribute`, from the balance, unstakes, `rounds_imbalance` and the other chain's stake.
  Decoys bid just under the estimate and still fail whenever `available` drops a little, and honest
  bids can't grow after the close.
- *Pricing eviction* (a margin over the evicted bid, or a fee on bids rejected for size). A margin is
  only a higher decoy rate, refunded anyway; a fee also hits honest bids that `available` shrank
  under.
- *Skip and walk on.* Decide already does this; the evicted real bids are gone by then.
- *Full seat fee on a fill.* It overcharges an honest boundary bid.
- *No cap on the fill.* One stake could pass the elector's limit and earn nothing on the excess.
- *A fill only when L′ ≥ S* (audit 2026-12-12, against dust fills on large collateral). The owner
  chose to disclose the dust fill instead. Such a loan is also a measured loan in the deposit
  pricing spec and can push its rate to the 25% cap for two rounds (deposits overpriced, to holders'
  gain); the same path exists today for a borrower who bids a tiny loan on purpose.
- *Two passes* (lend every bid that fits whole first, then fill oversized ones from what is left).
  Never worse than today for honest rounds, but needs a ranked temporary list carried across decide
  messages in the riskiest loop. The owner accepted the idle remainder instead.
- *Storing the original L.* A layout change for display only.

**The attack again** (today's figures: small round V = 4.14M, big 6.06M, decoy rate 100 per 1M,
r_pool 585,938, b_min 1, punishment 101 flat, request fee 0.725, Q = 680,000 GRAM, Z = 2.5M; checked
by both audits of 2026-12-12):

- Small round, 100 decoys of L = 4.15M (S = 2,431.6 + 415 + 1 + 101 = 2,948.6 GRAM each). Decoy 1 is
  filled to 2,497,051, decoy 2 to 1,642,949, the rest refunded. If the attacker makes both stakes
  fail, its collateral pays m′ + b_min + F′: about 4.14M × 685.938 / 1M + 2, plus 72.5 of request
  fees, about 2,914 GRAM per round. Stakers get the floor, about 2,426, instead of about 2,608 from
  an honest round: −182. Hipo gets about 414 of seat fees.
- Big round: three fills, the attacker pays about 4,232 GRAM, stakers −267.
- Other round sizes: when V falls just past a multiple of Z − S, the remainder is under Q and sits
  idle (about 27% of round sizes). Then, for example, V = 3.15M: one fill, 652k idle, the attacker
  pays about 1,787, stakers −521; V = 5.60M: two fills, 608k idle, the attacker pays about 3,499,
  stakers −603; the worst at today's sizes is V = 5.668M: 676k idle, stakers −646, the attacker
  pays about 3,499. With a later bid failing Q, the idle part is under its Q − S, about 677k (about
  430 GRAM of take). An attacker can widen the remainder by posting more collateral on one decoy,
  locked until decide. In rounds above about 1.3M the attacker always pays more than stakers lose.
  Below that, stakers can lose up to about 450 a round while the attacker pays as little as the
  request fees, plus about 2M to 2.5M of collateral locked until decide (example: V = 900k, the
  attacker pays about 225, stakers lose about 438). Below Q − S every fill fails, as today.
- An honest round can lose too (accepted): a top-ranked bid with L + S past Z that late unstakes
  shrank under is filled at Z − S, and a remainder under Q can leave smaller bids below it unlent
  where today they would be lent whole (example: V = 2.9M, bid A 3M filled to 2.498M, three 1M bids
  fail, 402k idle, about 253 GRAM). It needs a big top-ranked bid; today's top bids are 1M or less.
- A filled stake that fails is not a measured loan in the deposit pricing spec, so it does not move
  the deposit price.

## Changes

- `contracts/treasury.fc`
  - `decide_loan_requests`, first loop: the partial fill of Decision 1. It reads config 17's
    `min_stake` once per message (with config 40, before the loop).
  - The comments on the first loop and on eviction.
- `docs/architecture.md` (decide: partial fill), `docs/integration.md` (a decided loan can be smaller
  than the bid, down to 1 nanoGRAM; size collateral to the loan, because the pool takes its share of
  the reward on collateral too; the stored amounts are the filled ones), `graphs/` if the decide
  flow shows the reject.
- `tests/`: a new `tests/OversizedBid.spec.ts`; `MaxGas.spec.ts` (a 100-request round with fills) and
  `MinGas.spec.ts` re-measured.
- Outside this repo, before or with the upgrade: the fleet-borrower planner (a loan may come back
  smaller than bid; its yield and runway readings use the stored amounts), gauge and poker if they
  compare a loan with its bid.

## Invariants

- Every accepted loan's collateral covers its stored m′ + b_min + F′ + P(L′ + S), and, with the
  leftover spec, + P_e(L′ + A + S) after its top-up, while config 40 has not risen since.
- No fill takes a stake past C_f. A bid that fits whole is accepted whole, as today.
- Idle capital after decide is 0 unless every accepted loan took its full room (none accepted
  counts). A capped fill has no room, so its remainder idles only when every other accepted loan is
  at its limit too.
- A borrower never pays more than its bid rate on what it was lent: F′ ≤ F × L′ / L.
- The pool floor on a fill is at least r_f × L′ (m′ is rounded up from a value already rounded up).
- Decide never lends more than `available`, and a fill never leaves `available` negative.
- Settlement, eviction, the bid check and the sort order are unchanged.

## Compatibility

- **Stored layout.** No change: the request keeps its fields, with the filled values. Nothing to
  agree with the other two specs' append order.
- **Requests standing at the upgrade.** They were checked against m, F and P(L + S) on their full
  L, which covers any fill. A decide chain must not straddle the upgrade: the bundle's guard refuses
  the upgrade while a participation is `distributing`.
- **Messages and getters.** No change in shape. Values of a filled request are the filled ones.
- **Rollout.** Ships in the one treasury upgrade with the deposit pricing and leftover fixes.
  `docs/integration.md` is updated the same day (owner, 2026-12-12: no direct notice to bidders).
  Keep `min_request_stake` near the smallest elected stake of recent sets (838,510 GRAM on
  2026-12-12; Q is 680k): Q is a "never elected below" floor, and an honest bid filled between Q and
  the smallest elected stake may not be elected and then pays its floor for nothing. Raising Q
  raises the idle bound with it (Q = 838k: about 835k idle, about 526 GRAM of take).

## Acceptance criteria

All in `tests/OversizedBid.spec.ts` unless named.

- [ ] Idris's attack: 100 decoy bids larger than `available` at a high rate evict every real bid;
      at decide the first decoys are filled to L′ (capped at Z − S), take all of `available` at
      m′ and F′, and the rest are refunded. Σ(L′ + A) sent equals `available` to the nanoGRAM, and
      each stake sent uses the stored L′ (not the bid's L).
- [ ] A filled loan whose stake the elector rejects (bad signature) pays m′ + b_min + F′ from its
      collateral at recovery, and its L′ comes back in full.
- [ ] A fill stores L′, m′ = ceil(m × L′ / L) and F′ = floor(F × L′ / L), with the other request
      fields unchanged, checked to the nanoGRAM with L′ / L not a whole fraction.
- [ ] With Z set, a fill stops at Z − S and the rest of `available` goes to the next bid (also
      oversized: a second fill); its top-up is 0 (the leftover spec's room at C).
- [ ] With Z = 0, and with 0 < Z < Q, a fill is V (uncapped).
- [ ] With Z ≥ Q, a bid with S ≥ Z (Z lowered after the bid) gets no fill (L′ ≤ 0), is refunded,
      and decide does not throw.
- [ ] A fill with L′ + S below Q is rejected and refunded, and the walk goes on to fill a smaller
      bid below it. Q is checked with config 17's `min_stake` + 1 GRAM above `min_request_stake`
      too.
- [ ] A capped fill whose remainder is under every later bid's Q − S, with every other accepted
      loan at its limit, leaves that remainder on the treasury and nothing else idle; with a loan
      accepted whole earlier that still has room, that loan takes the remainder as top-up.
- [ ] A punished fill (fine P(L′ + S)) leaves no deficit, and L′ + m′ come back to the pool.
- [ ] A decide chain split across messages with a fill as the last item before the continuation
      gives the same result as one message.
- [ ] A bid with L ≤ V is accepted whole, as today, even with L + S past Z.
- [ ] An honest bid that `available` shrank under (unstakes between the close and decide) gets L′ and
      pays its rates on L′ at settlement.
- [ ] A filled loan's deposit pending take uses L′, m′ and its own share (the deposit pricing spec's
      k), and its `pending_take` returns to 0 after recovery.
- [ ] A request standing at the upgrade (fixture from the live 7cc86109 layout) can be filled by the
      new code.
- [ ] `MaxGas.spec.ts` (100 requests with fills across several decide messages) and `MinGas.spec.ts`
      stay green, and `npm run check` passes.

## Out of scope

- The deposit pricing and leftover top-up fixes (their own specs, same upgrade).
- Eviction, the bid check, the soft close, the request fee.
- Idris's bounty (the owner decides it separately).

## Open questions

None. The owner answered on 2026-12-12: cap the fill at the stake cap floor, scale the seat fee to
the fill, store no original L, and tell bidders through `docs/integration.md` only. After the audit
the same day: disclose dust fills on large collateral (no L′ ≥ S rule), and accept the idle
remainder after a capped fill (no second pass).
