# Deposit price from recent rewards

**Status:** approved

## Problem

A deposit mints at the price after the rounds that still owe their reward have paid
(`docs/architecture.md`, *Deposit flow*). What those rounds will pay is estimated as the sum
of their loans' pool floors m′. Since the seat fee auction (`2026-12-09-seat-fee-auction.md`),
m′ is a rate the governor sets, 585.938 GRAM per 1M lent today. It has nothing to do with the
reward the network actually pays.

On the chain the floor sat below the real pool take in all 23 rounds back-tested (median
7.45%, worst 9.96%). A depositor who deposits just before a settlement and unstakes just after
takes the difference from holders: about 17 GRAM per 1M deposited per round on average, 28 at
most. The only cost is gas, and the governance fee is 0. That is about 8,300 GRAM a year per
1M, for capital that is in the pool for minutes per round. The governor cannot close the gap
by tuning the floor. The floor is also the borrowers' minimum payment, and the governor does
not know what the next round will pay.

## In plain terms

When someone deposits, the treasury has to guess how much the rounds still running will add
to the pool, so the new depositor pays for their share of it. A guess that is too low hands
part of a reward to someone who arrived too late to earn it. Today the guess is the
borrowers' minimum payment, which is set by hand and is always too low.

From now on the treasury remembers what the last two rounds really earned per GRAM lent.
When it opens a new round for lending, it takes the higher of those two, adds a small margin
(2% to start), and uses that as its guess for the round. It never guesses below the minimum
payment. The guess is fixed for the round when lending starts, so the price a deposit sees
does not move until the round pays.

The network's reward per GRAM staked is steady from one round to the next: the median change
against two rounds back was 0.45% over 30 rounds, because issuance is fixed and total stake
moves slowly. On the 23 rounds back-tested, this rule left a timed depositor nothing.

- **Stakers:** no change to how rewards are paid. The margin makes each deposit pay about
  0.0015% more than its fair price, once, and that goes to existing holders. Unstaking is
  unchanged. One thing is new: when a round pays less than its guess, the deposit price drops a
  little at that settlement. Until now it could only rise.
- **Borrowers:** no change. Bids, seat fees, floors and settlement work as before.
- **Integrators:** `get_treasury_state` returns three more values at the end (38 instead of
  35), and each participation record in it grows. Every reader of it needs a release.
  `get_pending_take` keeps its shape.
- **Governor:** one new message sets the margin (capped at 10%), the two remembered rates, or
  both. A part left out stays as it is. A correction reaches only rounds that open after it,
  so the governor's script refuses a rate below the floor or far above the current rates
  unless forced. Settled
  rounds keep the rates up to date by themselves. The governor sets them by hand only
  to seed them after the upgrade, or when the reward changes faster than two rounds can follow,
  for example a large change in the network's inflation. A change of the borrowers' reward
  share needs no action: each loan is priced at the share it was bid with.

The main risk is a sudden jump of more than 2% in the network's reward, such as a large
exit of stake. Then a round or two are priced low and leak part of the jump, at most what
leaks every round today. In the other direction, a round that pays much more than usual
(a large gift to a loan, for example) cannot push the guess up by more than a quarter per
round, so depositors are never asked to pay far above the real reward.

This ships in one treasury upgrade together with the fix for unlent leftover and the
loan size limits, each with its own spec. No decisions are needed.

## Definitions

**Concepts**

- **Owing round**: a participation in `distributing`, `staked`, `validating`, `held` or
  `recovering` (`owes_reward?`). Its reward is not in `total_coins` yet.
- **Pending take** (`pending_take`): what an owing round is counted as paying the pool, per
  participation, gross of the governance fee. P is its sum over owing rounds.
- **Weighted lent amount**: a loan's L + A times the pool's share of the reward stored in its
  request. Rates are per GRAM of it, so a rate is the round's reward per GRAM lent before the
  borrower's share, whatever share each loan was bid with.
- **Measured loan**: a loan whose pool take came from its share of the reward, not from the
  floor: at its recovery reward ≥ 0 and reward × (65535 − b) / 65535 > max(m′, 1 GRAM). A loan
  the elector rejected or did not elect, one whose fine ate its whole reward (reward < 0) and one
  that paid only the floor are not measured loans. The 1 GRAM is there because an unelected loan
  does not come back at reward 0: the unspent part of the request fee's stake-path gas returns with
  it, about +0.18 GRAM in the sandbox and always under the request fee (0.725 GRAM). With a pool
  floor near 0 (below about 1,100 nanoGRAM per GRAM at L_min 680,000) m′ alone would let it count,
  and two such rounds would halve the rate (owner, 2026-12-13, from the money audit). A loan fined less than its reward can still be
  one, and pulls the rate down by about its fine over its reward (one 2M loan fined 101 GRAM:
  about 8%), which the higher of two absorbs.
- **Measured rate**: what a settled round's measured loans paid the pool per GRAM of their
  weighted lent amount, gross of the governance fee. Two are kept: the last and the one before. The
  governor may also set both by hand (Decision 5); the name stays.
- **Pricing rate**: the rate an owing round is priced at, fixed in `distribute` when the round
  opens for lending.
- **Margin**: the governor's markup on the higher measured rate.
- **Settled round**: a round whose last loan has recovered, so it leaves `owes_reward?`.
  Rounds settle out of order: an elector rejection settles a round in seconds.

**Formula parameters**

| Symbol | Meaning | Unit | Rounding / range |
|---|---|---|---|
| L | a loan's `loan_amount` | nanoGRAM | as stored in the request |
| A | a loan's `accrue_amount` as stored in its request | nanoGRAM | 0 in decide's no-top-up branch, whatever the local offer was |
| b | a loan's `borrower_reward_share` as stored in its request | out of 65535 | 0 to 65534 (`set_reward_share` refuses 65535) |
| b_cfg | the current `reward_share` in `loan_config` | out of 65535 | 0 to 65534 |
| m′ | a loan's stored `min_payment`: the pool floor on L only, not scaled to A, since the bundled leftover fix (`2026-12-12-leftover-top-up-share-only.md`) | nanoGRAM | as stored at decide |
| R_s | a participation's `total_staked`, the sum of L + A | nanoGRAM | as stored |
| R_r | a participation's `total_recovered` | nanoGRAM | as stored |
| w | a loan's weighted lent amount, (L + A) × (65535 − b) / 65535 | nanoGRAM | floor |
| W | a participation's sum of w over its measured loans, added at each recovery | nanoGRAM | 0 when absent |
| G | a participation's sum of `new_coins` over its measured loans, added at each recovery | nanoGRAM | 0 when absent |
| g | `governance_fee` | out of 65535 | 0 to 65535, read when the round settles |
| r_f | the pool floor rate | nanoGRAM per GRAM lent | as stored in `auction_floors` |
| ρ_last, ρ_prev | the two measured rates | nanoGRAM per GRAM of weighted lent amount | uint24, 0 when none |
| ρ_base | max(ρ_last, ρ_prev, ceil(r_f × 65535 / (65535 − b_cfg))): r_f is the pool's take, so it is grossed up by the share to match ρ | nanoGRAM per GRAM | |
| ρ_cap | the most a new measured rate may be | nanoGRAM per GRAM | ceil, capped at 2^24 − 1 |
| ρ_new | the measured rate of the round that just settled | nanoGRAM per GRAM | ceil, capped at ρ_cap |
| μ | the margin | out of 65535 | uint16, 0 to 6554 (10%), 1311 (2%) by default |
| ρ_p | a participation's pricing rate | nanoGRAM per GRAM | ceil, capped at 2^24 − 1 |
| k | a loan's pending take | nanoGRAM | ceil |
| P_net | P less the governance fee | nanoGRAM | as today |

## Decision

1. **The measured rate.** When a participation with W > 0 settles and g < 65535:

       ρ_cap = 2^24 − 1                               if ρ_base = 0
       ρ_cap = min(2^24 − 1, ceil(ρ_base × 5 / 4))    otherwise
       ρ_new = min(ρ_cap, ceil(G × 10^9 × 65535 / (W × (65535 − g))))
       ρ_prev ← ρ_last
       ρ_last ← ρ_new

   At each recovery in `recover_stake_result`, a measured loan adds its `new_coins` to G and
   its w (from its stored L, A and b) to W; any other loan adds nothing. G is the pool's net
   gain from the round's measured loans. Grossing up by 65535 / (65535 − g) puts the rate on the
   same footing as m′, which is gross. Dividing by W takes out each loan's pool share, so the
   rate is the reward per GRAM lent and does not depend on the share the loans were bid with.
   There is no fallback: a record from before the upgrade reads W = G = 0 and gains them from
   its recoveries after the upgrade, so it measures over the loans that recovered after it.
   Numerator and denominator always come from the same loans. Its loans carry the old scaled m′,
   which an honest elected loan's share still exceeds (about 1.07 × r_f × (L + A)).

   Only measured loans count because the others say nothing about the network's reward, and
   with share-only top-ups (the bundled leftover fix) they could be used to pull the rate down
   cheaply: a 1 GRAM loan with a large top-up and a stake the elector rejects pays m′ on its
   1 GRAM, while its w counts the whole top-up (audit 2026-12-12, about 2 GRAM per round to
   bring the price to the floor). Left out, such a loan does not move the rate at all.

   The update runs wherever a participation becomes `ready_to_burn` with W > 0: in
   `recover_stake_result` and in `process_loan_requests`, which settles a round whose loans
   all recovered before its last continuation. A round with no measured loan (it lent nothing,
   or every loan was rejected, unelected, punished or paid only the floor) has W = 0 and does
   not update the rates, so the next round prices from the last real measurements. Neither does
   a round that settles while g = 65535, when P_net is 0 anyway. A measured loan whose own
   stake was partly parked (it earned on less than it was lent) still measures low; the
   bundled leftover fix keeps the top-up from being parked this way (its Decision 2), and
   Decision 2 here never prices below the grossed floor rate.

   The cap bounds what a round that pays far above the norm can do to the next two rounds:
   a gift to a loan contract (anyone may `top_up` one, and it counts as reward), a borrower's
   large own stake (the pool takes its share of what the collateral earns too, while the rate
   is per GRAM lent), or a governor who changes g between a round's recoveries. Each settlement
   can raise the rate by at most a quarter over the higher of the last two. The real
   round-to-round change was 5.4% at worst. With no history the bound is a quarter above the
   floor rate grossed up by the share. With no history and no floor (r_f = 0) there is no bound,
   so the rates can leave
   0. If the floor rate is set far below the real rate, the first settlements after the upgrade
   climb to it a quarter at a time, priced at no less than the floor meanwhile.

2. **The pricing rate.** In `distribute`'s lending branch, where the participation is reset for
   decide:

       ρ_p = min(2^24 − 1, ceil(max(ρ_last, ρ_prev, ceil(r_f × 65535 / (65535 − b_cfg)))
                                × (65535 + μ) / 65535))

   The floor term (amended on 2026-12-12 for the bundled leftover fix, approved by the owner)
   keeps a rejected round with a large share-only top-up from pulling the price below the
   grossed floor rate. It is the same term as in Decision 1's ρ_base. It is stored in the
   participation, with W = 0 and G = 0. `decide_loan_requests` only reads it. Decide
   runs as a chain of messages, and a margin change or a settlement between two of them must not
   price one round's loans at two rates. A later change to μ or to the measured rates does not
   reprice a round once it is open.

3. **A loan's pending take.** Where `decide_loan_requests` adds m′ to `pending_take` today
   (both the top-up branch and the no-top-up branch), with A and b from the request as stored:

       w = floor((L + A) × (65535 − b) / 65535)
       k = max(m′, ceil(ρ_p × (L + A) × (65535 − b) / (65535 × 10^9)))

   `recover_stake_result` subtracts the same k, worked out again from the request and the
   participation's ρ_p, clamped at the participation's `pending_take` as today.

4. **The deposit is unchanged.** `tokens = coins × total_tokens / (total_coins + P_net)`, with
   P_net from `pool_pending_take` as today. `deposit_coins` gains no gas.

5. **The governor's setter.** A new governor message, `set_deposit_pricing` (query_id,
   margin Maybe uint16, rates Maybe (rate_last uint24, rate_prev uint24)), sets μ, the pair
   ρ_last and ρ_prev, or both. A part left out keeps its stored value. A margin-only change
   therefore never touches the rates: the governor is a multisig, its order lands hours after
   it is proposed, and carrying the rates read at proposal time would roll back a settlement
   that came in between. The two rates are always set together, so a correction cannot leave a
   wrong value in the other one. It is refused from anyone but the governor and when the margin
   is above 6554, and a refused message changes nothing. The rates may be anything a uint24
   holds. It may be sent at any time: the three values are read only in `distribute` and at
   settlement, so an open round keeps its ρ_p. A hand-set rate then works like a measured one:
   the next settlement shifts it into ρ_prev, and the cap counts from it.

   A correction reaches only the rounds that open after it. A round already open keeps its ρ_p
   until its last loan recovers, about a day and a half. So the governor script guards against
   a typo: it refuses rates below the floor rate grossed up by the share, or above 1.5 ×
   max(current ρ_last, ρ_prev, grossed floor rate), unless given an explicit force flag, and
   before sending it prints the resulting ρ_p and the change in the deposit price per 1M GRAM.
   The guard is in the script, not on chain, because an on-chain ceiling tied to the floor would
   also block a real rise in inflation. To return to floor pricing, the governor sets both rates
   to the grossed floor rate, or uses the force flag for 0.

   It is for seeding the rates after the upgrade, and for a change in the reward that the
   measured rates would follow too slowly or would cap: a large change in the network's
   inflation, or a period of rounds that measure wrongly. One such case: if the network's reward
   falls below the pool floor, loans stop being measured loans and the rates stay at their last,
   higher value, so deposits are overpriced (to holders' gain) until the governor sets the rates
   lower. The governor is trusted with it as
   with the floor rate. Setting a rate too high overprices deposits, up to about 1.6% at the
   uint24 limit, and the money goes to holders. Setting it too low can never price below the
   floor, so at worst it brings back today's leak.

**Why this form** (a back-test on mainnet data on 2026-12-12, rounds 1795247880 to 1796886280):

| Rule | Timed depositor's gain per 1M per round, mean / max |
|---|---|
| Today (floor) | 17.2 / 28 GRAM |
| Last round only, no margin | 1.75 / 18.7 |
| Mean of the last two, no margin | 2.3 / 10.2 |
| Higher of the last two, no margin | 0.56 / 4.7 |
| Higher of the last two + 1% | 0.08 / 1.5 |
| Higher of the last two + 2% | 0 in 23 of 23 |

The back-test measured the pool's take per GRAM lent. The share did not change in that period,
so dividing by it scales every rate alike and the table holds. The chain elects alternating
halves. When round B opens, the most recent settled round is normally B − 2, the same half.
Taking the higher of two also means one bad round, deliberate or not, cannot pull the price
down.

**Rejected:**

- *The APY fields* (`previous_rate`, `mid_rate`, `current_rate`). They are snapshots of the
  hGRAM price, so their growth is the whole pool's, idle coins included. The share lent swings
  from 2.9M to 6.0M of 10.2M, so they would mis-predict a round's take by up to 2×.
- *A rate per GRAM of the whole stake, collateral included.* It would be exact for a
  borrower's own stake, but collateral is not bounded (`max_stake` caps the top-up, not S). A
  1 GRAM loan with 500k of collateral and a signature the elector rejects pays about 4 GRAM,
  adds 500k to the denominator, and pulls the next round's rate under the floor. Done every
  round, that brings back today's full leak. Per GRAM lent, that loan adds 1 GRAM. A large own
  stake that is honestly elected still raises the measured rate, and the cap bounds that at a
  quarter.
- *Rescaling the stored rates when the reward share changes.* Rounds bid at the old share keep
  settling after the change and overwrite the rescaled rates, so the leak returns a round
  later. And a raise priced the next round low. Weighting each loan by its own stored share is
  exact at any timing.
- *Summing each loan's gross take instead of grossing up at the end.* Exact against a g change
  mid-round, but it needs another stored sum. The cap bounds that case to a quarter per
  settlement. A governor who repeats it every round could walk the rate to the uint24 limit in
  about 15 settlements, paying away each round's last-loan fee; for a trusted governor this is
  accepted. g is 0.
- *Measured rates only, with no setter.* Chosen first, then changed by the owner on
  2026-12-12: a large change in the network's inflation, or another event the last two rounds
  do not show, would leave the price wrong for rounds, and the 25% cap would slow a real rise.
  Without a seed the rates also start at 0, which leaves up to two settlements at today's leak
  after the upgrade.
- *A seed in the migrator.* The setter does the same job, right after the upgrade, without
  baking numbers into upgrade code.
- *Deferred minting.* It is exact, but it brings back the bills and the wait that instant mint
  removed.
- *A governor-set pricing rate.* It would need tuning, the same problem as the floor.
- *Dropping the floor from the price.* The floor is what an elector-rejected or unelected loan
  pays out of its collateral, so it is a lower bound of what every round pays. Keeping it means
  the price never falls below today's.

## Changes

- `contracts/treasury.fc`
  - `loan_config`: append ρ_last uint24, ρ_prev uint24 and μ uint16 after
    `seat_fee_recipient`. They are read only when bits remain; a config without them reads
    ρ = 0 and μ = 1311. `pack_loan_config` always writes them, and every setter carries them
    through the unpack and pack tuple.
  - Participation: append ρ_p uint24, W coins and G coins after `pending_take`. They are read
    only when bits remain; a record without them reads ρ_p = W = G = 0, which makes k = m′, as
    those rounds were priced. Carried through every pack.
  - `distribute`: compute and store ρ_p, W = 0, G = 0 (Decision 2).
  - `decide_loan_requests`: add k (Decision 3).
  - `recover_stake_result`: subtract k; for a measured loan add w to W and `new_coins` to G.
    When the round settles, update the measured rates (Decision 1) and repack `loan_config`.
  - `process_loan_requests`: the same rate update where it settles a round.
  - `set_deposit_pricing`: the new governor handler (Decision 5).
  - `get_treasury_state`: append ρ_last, ρ_prev, μ, making 38 values.
- `contracts/imports/constants.fc` (the new op, and an error code if one is needed),
  `contracts/schema.tlb`, `wrappers/Treasury.ts` (the new op, the three getter values,
  `participationDictionaryValue` with ρ_p, W and G, `sendSetDepositPricing`).
- `scripts/`: a governor script that sends `set_deposit_pricing`, with the range guard and the
  printout of Decision 5, and the seeding step in `scripts/upgrade_treasury.md` (see Rollout).
  When the seed is built before the upgrade, the guard reads the old 35-value getter as
  ρ_last = ρ_prev = 0.
- `docs/architecture.md` *Deposit flow*, `docs/integration.md` (getter shape, participation
  record, new op), `graphs/` if a deposit or recovery flow shows the pending take.
- The getter consumers: the list in `scripts/upgrade_treasury.md`, *Changing the shape of a
  getter* (website, mcp, sdk, sdk-example, gauge with its 35-field alert, borrower,
  fleet-borrower, poker, club-server, jackpot, the DefiLlama adapters, the runbook pages). Any
  of them that parses the participation records in the dict at index 7 must accept the longer
  record.

## Invariants

- **The unstake price ignores P.** `reserve_tokens` and `burn_tokens` use
  `muldiv(tokens, total_coins, total_tokens)` (`treasury.fc:577`, `:739`), as does the legacy
  `mint_tokens` (`:705`). Unchanged. A deposit followed by an unstake can gain only across a
  settlement whose real take beats k.
- **The price is never lower than today's.** k ≥ m′ for every loan, so P is at least today's P.
- **Each round removes what it added.** ρ_p is fixed before the first decide message, and k at
  recovery uses the same L, A, b, m′ and ρ_p as at decide: the request carries L, A, b and m′
  unchanged from accrued to staked to recovering. So a round's `pending_take` returns to 0 as
  its loans recover. The clamp keeps it from going negative for a record that never counted a
  loan. A residue on a settled round does nothing, because only owing rounds are summed.
- **Settlement cannot be blocked.** `recover_stake_result` is non-bounceable. The new reads
  stop at the end of the cell when the bits are missing. The rate arithmetic is capped before
  each `store_uint`, divides only by W > 0, 65535 − g > 0 and 65535, and its largest product is
  far below 2^256, so it cannot throw.
- **The exchange rate only rises at a settlement's credit.** Untouched: `total_coins` is
  credited as today. The deposit price, which includes P, may now step down at a settlement
  whose take is below k.
- **Borrowers' terms are untouched.** Nothing in the bid check, the decide order, the top-up
  or the settlement split reads ρ or μ.
- **One rate per round.** No path recomputes ρ_p after `distribute`.

## Compatibility

- **Storage.** The appended fields are read only when present, the way the seat fee was added
  to `loan_config` (`2026-12-01-seat-fee.md`). Live participations keep k = m′ and measure
  against R_s weighted by the current share. Live `loan_config` reads μ = 2% and no measured
  rates. No migrator step is needed for this change.
- **No upgrade while a round is distributing.** A decide chain that straddles the upgrade
  would price part of a round with no ρ_p and part with one, and the leftover fix's room rule
  would change mid-chain. The bundled upgrade must refuse to land while any participation is `distributing`, as
  the seat fee auction migrator's guard 0xa101 did: the bundle ships a guard-only upgrade migrator
  that throws while any participation is `distributing` and changes nothing else (owner,
  2026-12-13), retired in the following release. A refused order is resent after the round leaves
  `distributing`.
- **The bundled upgrade.** The unlent leftover fix and the loan size limits may also append
  to `loan_config` or to the participation record. The three specs must agree on one append
  order before any of them is built.
- **Messages.** One new governor op. No change to any user, borrower or wallet message.
- **Getters.** `get_treasury_state` grows from 35 to 38 values, appended (39 in the bundle: the
  leftover fix appends its fine knob after μ, in `loan_config` and in the getter), and its
  participation records grow by 24 bits plus a coins field. Every consumer named above needs a
  release before or with the upgrade, as for the 33 → 35 change on 2026-12-11.
  `get_pending_take` and `get_participation` keep their shapes.
- **Rollout.** Built after approval and kept on main undeployed. It ships in one treasury
  upgrade together with the unlent leftover fix and the loan size limits. Right after the
  upgrade, the governor sends `set_deposit_pricing` with the last two settled rounds' rates and
  no margin (the default 1311 stands), in the same multisig order as the upgrade and right after
  it, away from an election window. Messages from one sender to one destination arrive in
  order, so nothing from the governor comes between, and if the upgrade is refused the old
  code rejects the setter with no effect (its op must be one the live code does not handle).
  A message from another account can still land in the gap: a round opened there prices at the
  floor for its life, today's leak for one round, and a settlement there loses one measurement
  that the seed then overwrites. The rates are worked out off-chain by Decision 1's formula: the pool's gain over
  the weighted lent amount, rounded up, grossed up by g, with each round's own share. Settled
  rounds have left the participation dict, so the run-book names the source of their
  `total_staked` and `total_recovered`: the `recover_stake_result` traces, or the back-test
  script's data. Until the seed lands the rounds price at the floor, as today.

## Acceptance criteria

All in `tests/DepositPricing.spec.ts` (beside the older `DepositPrice.spec.ts`) unless named.

- [ ] A deposit while a decided round owes pays k = max(m′, ceil(ρ_p × (L + A) × (65535 − b)
      / (65535 × 10^9))) per loan, checked against `get_pending_take` and the minted tokens,
      with ρ_p above and below the floor.
- [ ] In decide's no-top-up branch, k uses the stored A = 0, not the offered top-up, and so
      does w at recovery.
- [ ] A settled round with measured loans shifts ρ_last into ρ_prev and stores ρ_new from G and
      W, matching the formula to the nanoGRAM, with g > 0, and with a punished loan in the round
      (left out of G and W).
- [ ] Two rounds with the same reward per GRAM lent, one bid at b = 1803 and one at b = 8192,
      measure the same ρ (within rounding), and each is priced at its own share.
- [ ] A loan of 1 GRAM with a large top-up and very large collateral, rejected by the elector,
      in a round with other measured loans, leaves the round's measured rate exactly as without
      it. So does a loan that paid only the floor.
- [ ] A round whose gain would measure above ρ_cap (a `top_up` gift to its loan contract)
      stores exactly ρ_cap. With no history ρ_cap is 5/4 of the floor rate grossed up by the
      share; with no history and r_f = 0 the measured rate is stored uncapped.
- [ ] A round that lent nothing leaves both measured rates unchanged.
- [ ] With both measured rates below the grossed floor rate (rates set to 0, or real rounds
      that paid little), ρ_p is the grossed floor rate times (65535 + μ) / 65535, rounded up.
- [ ] A round whose stakes the elector rejects leaves both rates unchanged, whether it settles
      in `recover_stake_result` or in `process_loan_requests`.
- [ ] ρ_p is fixed in `distribute`: a margin change and a settlement landing between two decide
      messages of a multi-message round leave every loan of that round at the same ρ_p, and its
      `pending_take` returns to 0 after the last recovery.
- [ ] Every round's `pending_take` returns to 0 after its last loan recovers, with and without
      top-up (also `tests/Getters.spec.ts`).
- [ ] A participation record and a `loan_config` packed by the live code (7cc86109 layout) read
      as ρ_p = W = G = 0, ρ = 0, μ = 1311, measure over the loans that recover after the
      upgrade (none measured: no update), and settle without throwing (a fixture from the live
      layout).
- [ ] Every governor setter keeps ρ_last, ρ_prev and μ as they were, except
      `set_deposit_pricing`.
- [ ] `set_deposit_pricing` is refused from a non-governor and with a margin above 6554, and a
      refused message changes nothing. It is accepted at margin 0 and 6554 and at rates 0 and
      2^24 − 1, stores exactly the values sent, and returns the excess gas as the other setters
      do.
- [ ] A margin-only `set_deposit_pricing` landing after a settlement leaves that settlement's
      ρ_last and ρ_prev in place. A rates-only one leaves μ in place.
- [ ] At rates 2^24 − 1 and margin 6554, ρ_p clamps to 2^24 − 1, deposits are priced from that
      k, and `pending_take` returns to 0 after the last recovery, without a throw.
- [ ] The governor script refuses rates outside [grossed floor rate, 1.5 × max(ρ_last, ρ_prev,
      grossed floor rate)] without its force flag, and prints the resulting ρ_p and the deposit
      price change per 1M before sending (a test of the script's check function).
- [ ] A rate set by hand is used by the next round to open, does not change the ρ_p of a round
      already open, is shifted into ρ_prev by the next settlement, and is the base of that
      settlement's cap.
- [ ] The caps hold at their limits (ρ_cap, 2^24 − 1) without a throw, and a round with W = 0
      leaves the rates unchanged.
- [ ] `get_treasury_state` returns 39 values with ρ_last, ρ_prev and μ at indices 35–37 (f_g at
      38, leftover spec), and the wrapper parses the longer participation records
      (`tests/Getters.spec.ts`, `wrappers/Treasury.ts`).
- [ ] The guard-only upgrade migrator refuses the upgrade while a participation is `distributing`
      and lands it otherwise with storage unchanged (`tests/TreasuryMigration.spec.ts`).
- [ ] `MaxGas.spec.ts` and `MinGas.spec.ts` stay green, and `npm run check` passes.

## Operating rule: the pool floor bounds the price (owner, 2026-12-13)

The money audit found that the measured rate can be pushed down on purpose: a small gift to an
unelected loan's contract, or a pre-funded rejected bid of one's own, lifts its share past
max(m′, 1 GRAM) and makes it a measured loan. The gift needed is about m′ × 65535 / (65535 − b),
which goes to the pool, and ρ_p never falls below the grossed floor rate, so the worst case is the
floor-only pricing of before this change. At the floor 585,938 that is about 412 GRAM per 680,000
GRAM loan. At a floor near 0 it costs 1 to 3 GRAM and can halve the price for two or three rounds
(about 640 GRAM per round to a timed 10M depositor, against about 210 GRAM of cost). The owner
accepted this with a rule instead of code: **the governor never sets the pool floor rate near 0**;
the floor is what bounds manipulation of the deposit price. A plan to set it to 0 first adds a bar
that scales with the expected take (a loan is measured only when its share passes half of
ceil(ρ_p × w / 10^9)); that bar was declined for now because a sudden halving of real rewards would
leave no loan measured and hold the rate high until the governor reseeds it.

## Out of scope

- Unlent leftover when collateral is short (the top-up problem): its own spec, same upgrade.
- Oversized-bid eviction (Idris, 2026-12-11): its own spec, same upgrade.
- The unstake price, the borrower's settlement split, the seat fee and the floor's role in bids.
- Found by the audits, older than this change, not fixed here:
  - `provide_current_quote` quotes `total_coins / total_tokens` without P, so an app that
    prices deposits with it shows a price slightly too low.
  - `recover_stake_result` ignores the `ok?` flag: a `recover_stake_error` books the whole loan
    as a shortfall and settles the round.
  - `on_bounce` accepts a bounced `proxy_new_stake` and leaves the request in `staked`; whether
    that round can still settle was not checked.

## Open questions

None.
