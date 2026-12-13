# Leftover top-up owes only the pool's share

**Status:** approved

## Problem

Since the seat fee auction (`2026-12-09-seat-fee-auction.md`), a winner's top-up (its slice of
the leftover capital) is limited by its collateral as well as its stake cap. Each loan owes the
pool floor m′ and the seat fee F′ scaled to everything lent, L + A, and its collateral has to
cover both. So each GRAM of top-up needs about 1/1,500 GRAM of extra collateral at today's rates.
A borrower that posts collateral at the edge of the request check gets no top-up at all. The
leftover the other winners can't take waits on the treasury for the next round, and stakers earn
nothing on it.

Today only our own fleet-borrower posts the extra (about 1,556 GRAM of collateral per bid against
a minimum of 827.695, capped at 2,000), which is what trips its "seat runway short" alert. Rivals
post edge collateral. The owner accepted the idle capital on 2026-12-09 as the price of never
charging a borrower more than its collateral covers. On 2026-12-12 they asked to fix it: pool money
should not depend on borrowers agreeing to post more.

## In plain terms

When a round has more capital than the winners asked for, the treasury hands the rest out among
the winners as a top-up. Today a winner only gets a top-up if it posted extra collateral to pay
the pool's minimum and Hipo's seat fee on that extra. Most don't, so the extra sits idle.

After this change, the top-up is free of both. The pool's minimum and the seat fee are charged on
the loan the borrower asked for, exactly as bid, and never grow with the top-up. The top-up only
earns the pool its usual share of the validator reward. So the collateral that is enough for the
loan is enough for any top-up, and the leftover is lent out up to each borrower's stake cap.

- **Stakers:** the leftover earns its share of the reward instead of nothing. In a round where a
  stake is rejected or unelected, the top-up comes back and earns nothing, which is what it earns
  idle today. Stakers are never worse off than now.
- **Borrowers:** they pay the floor and seat fee they bid, on the loan they asked for, and no more.
  A top-up they did not ask for can no longer cost them a floor their collateral can't pay. They
  get their own share of the reward on the top-up. A bid with no stake cap is now capped at the
  stake ceiling (the loan size limits spec), so one wallet can't soak up the whole leftover.
- **Hipo:** no seat fee on the top-up. Today almost no top-up pays one (rivals take none, and ours
  is a wash), so revenue barely changes.
- **Integrators:** no change to the bid. `get_treasury_state` gains one value at the end (the fine
  knob below). The stored `min_payment` and `seat_fee` of a decided loan now hold the amounts on L,
  not scaled up to L + A, so readers of those values see smaller numbers for loans with a top-up.
- **Deposit price:** the bundled deposit pricing spec was amended so its rate never falls below the
  pool floor; without that, a rejected round with a large top-up could pull the deposit price down.

- **Punishment:** no top-up may put stakers at risk (owner, 2026-12-12). A top-up is extra stake,
  and if the network ever fines a validator in proportion to its stake, a bigger stake means a
  bigger fine, which the collateral might not cover. Mainnet has no such fine today: there is no
  config 40, so the fine is a flat 101 GRAM whatever the stake, and the validators' usual software
  (mytonctrl) votes only for complaints with exactly that fine. Two things would have to change
  for a proportional fine to bite: a config 40 vote, which can pass within minutes of appearing,
  and a mytonctrl release that follows it, which is public and slower. So decide sizes every
  top-up so the collateral covers the fine at the higher of the network's proportional rate and a
  rate the governor sets, which starts at 0. An alert fires on a config 40 proposal or a mytonctrl
  or lite-client release that changes the fine, and the governor or the halter raises the rate,
  which shrinks or stops top-ups from the next decide on. Each top-up is also at most the loan
  itself, so its extra exposure is never more than the loan's own, which stakers have carried
  since 2023. What is left: top-ups already decided when such a change lands, up to two rounds of
  them, each exposed to at most the proportional fine on its top-up.
- **Parking:** a top-up only goes to a stake that will be elected in full. A bid that signs a
  lower `max_factor` than the network allows is refused, and no top-up takes a stake past the stake
  ceiling of the loan size limits spec, which stays under the elector's limit. Otherwise a borrower
  could take a free top-up and have the elector hand it back unearned, locking pool money for a
  day.

The main risk is in decide, the water-fill that hands out the leftover. A mistake there could
leave capital idle (no loss), stake a loan above what the elector accepts (the stake is returned
and earns nothing for a round), or size a top-up past what the collateral covers under the fine
knob. Settlement, the riskiest path, does not change.

No decisions are open (see Open questions). The owner's answers on 2026-12-12 are recorded in
Decision.

## Definitions

**Concepts**

- *Top-up* (`accrue_amount` in the identifiers, "accrual" in older specs): the leftover capital a
  winner receives on top of its requested loan, from decide's water-fill.
- *Lent*: L + A, as in the seat fee auction spec. The collateral is not lent.
- *Share-only*: the top-up owes the pool its share of the reward (`treasury_reward`'s
  `reward × (65535 − b) / 65535`) and nothing else: no floor, no seat fee.
- *Stake cap* (`max_stake`): the most a borrower stakes in total, loan + top-up + collateral.
  `request_loan_v2` raises a non-zero cap below the stake ceiling T to it (loan size limits spec);
  0 means no cap of the borrower's own.
- *Grossed floor rate*: ceil(r_f × 65535 / (65535 − b_cfg)), as in the deposit pricing spec.
- *Config 40*: the network's recommended punishment for a misbehaving validator, a flat fine plus
  a part proportional to the stake. Validators' complaint software follows it, and so does the
  treasury's `punishment_params`. Absent on mainnet on 2026-12-12, which both read as 101 GRAM flat.
- *Assumed fine part* (f_g): the governor's floor under config 40's proportional part, used only to
  size top-ups. Stored in `loan_config`.
- *Stake ceiling* (T): config 17's `max_stake_factor` × the minimum loan, defined in
  `2026-12-12-loan-size-limits.md`.

**Formula parameters**

| Symbol | Meaning | Unit | Rounding / range |
|---|---|---|---|
| L | requested loan (`loan_amount`) | nanoGRAM | > 0 |
| A | top-up (`accrue_amount`) | nanoGRAM | ≥ 0, from the water-fill |
| S | collateral (`stake_amount`) | nanoGRAM | ≥ 0 |
| m | the pool floor on L, as stored by `request_loan_v2` (`min_payment`) | nanoGRAM | stored, unchanged at decide |
| F | the seat fee on L, as bid (`seat_fee`) | nanoGRAM | stored, unchanged at decide |
| b_min | `fee::min_burn` when the request's burn fee is non-zero, else 0 | nanoGRAM | constant |
| φ, f | config 40's flat fine and proportional fine | nanoGRAM; 2^-32 per nanoGRAM | as `punishment_params` reads them |
| f_g | the assumed fine part, governor-set | 2^-32 per nanoGRAM | uint32, default 0 |
| f_e | the fine part used for top-ups: max(f, f_g) | 2^-32 per nanoGRAM | exact |
| P_e(x) | min(x, φ + floor(x × f_e / 2^32)) | nanoGRAM | floor; equals P(x) when f_g ≤ f |
| T | the stake ceiling: min(floor(L_min × 10^9 × φ_17 / 65536), config 17 `max_stake`), from `2026-12-12-loan-size-limits.md` | nanoGRAM | floor |
| C | the most total stake a top-up may reach | nanoGRAM | min of `max_stake` (when non-zero) and T |
| X | the most total stake this loan's top-up may reach: min(C, L + S + L) | nanoGRAM | exact |
| room | the most top-up the loan may take, or −1 for no limit | nanoGRAM | ≥ 0 or −1, capped below 2^120 |

## Decision

1. **The top-up is share-only.** In `decide_loan_requests`, a loan's stored `min_payment` stays m
   and its `seat_fee` stays F, whatever its top-up. The lines that scale them to L + A
   (`accrued_min_payment`, `accrued_seat_fee`) go. Settlement does not change: it already takes
   `min(max(m, reward × (65535 − b) / 65535), reward + S)` for the pool, then the burn, then the
   seat fee from what is left. A larger A gives a larger reward, so the pool's take with a top-up
   is never below its take without one. (Owner, 2026-12-12: no floor on the top-up; no seat fee
   on the top-up.)

2. **The room no longer counts m and F per GRAM** (simplified on 2026-12-12 with
   `2026-12-12-loan-size-limits.md`). `accrual_room` becomes:

       X      = min(C, L + S + L)            (the cap C, and A ≤ L)
       room_X = max(0, X − L − S)
       room   = room_X                       if f_e = 0
       room   = room_X                       if f_e > 0 and S − m − b_min − F ≥ P_e(L + S + room_X)
       room   = 0                            otherwise

   With f_e = 0 (mainnet today: no config 40, so 101 GRAM flat at any stake, and f_g = 0) the
   collateral sets no limit on the top-up, and only the cap and the loan size do. With f_e > 0 a
   loan gets its whole room or none: all-or-nothing replaces the exact bound of the first version,
   with no division, at the cost of idling some leftover for a borrower whose collateral covers part
   of the fine on its full room (only once a proportional fine is in force). The accrual key and the
   one-pass water-fill keep their form: room is still a per-loan constant.

   The `L` term caps every top-up at the loan itself (A ≤ L): its extra exposure to a proportional
   fine is then never more than the loan's own (the owner's rule that no top-up may endanger
   stakers), and in today's rounds the leftover (about 2M) is below the winners' ΣL (about 4M), so it
   binds no one. A borrower can't take less: a non-zero `max_stake` below T is raised to T, as it
   was raised to the stake cap floor before.

   The cap: C = min(`max_stake` if non-zero, T), where T is the stake ceiling of the loan size
   limits spec (config 17's `max_stake_factor` × the minimum loan, 3,060,000 GRAM at L_min 680,000).
   A top-up never takes a stake past T, which stays under the elector's limit while the minimum loan
   is close to the lowest stake a newcomer could be elected with (loan size limits spec, Decision 3). Stake past the elector's limit is credited back
   unearned and locked until the hold ends, so a top-up there would cost the pool a round of take
   for nothing. A bid signing a lower `max_factor` than config 17's is refused at the bid (loan size
   limits spec), so decide no longer reads it. A stored request is not changed.

3. **The exact check.** Before storing a top-up, decide checks
   `S ≥ m + b_min + F + P_e(L + A + S)`. The room and the check use the same config 40 and f_g in
   the same message, so the check never fails while room > 0. It fails only when even A = 0 does
   not fit: config 40 rose since the bid, or f_g > 0 with collateral at the edge. The loan is then
   still lent L with A = 0, its request stored unchanged, and its share goes on to the loans after
   it, as today.
   `pending_take` grows by m (the deposit pricing spec, built in the same upgrade, replaces this
   with its k, which uses this m).

4. **No top-up that endangers stakers: the fine knob** (owner, 2026-12-12). A new message,
   `set_assumed_fine` (query_id, fine_part uint32), stores f_g in `loan_config`. The governor may
   set any uint32; the halter may only raise it, so a reaction does not wait for a multisig.
   2^32 − 1 assumes a fine of the whole stake and in effect turns top-ups off. It is refused from
   anyone else, and from the halter when the value is not above the stored one; a refused
   message changes nothing. Decide reads
   f_g once per message, with config 40, so a change reaches the next decide message; a top-up
   already stored is not undone. f_g never lowers the fine below config 40's own part, and it is
   used only for the top-up: the bid check in `request_loan_v2` stays on config 40 alone, as today.

   The governor or the halter raises f_g as soon as either gate moves: a config 40 proposal with
   a proportional part, or a mytonctrl or lite-client release that changes which complaint fines
   validators vote for. The value is the largest proportional part any branch of the new config
   (severity, long, medium) can give, times 8/7, because the lite-client accepts a suggested fine
   up to 8/7 of its own, clamped at 2^32 − 1; the governor script works it out from the
   proposal's fields. Once config 40 is live, f_g stays at the script's value rather than going
   back to 0, because `punishment_params` reads neither the medium branch nor the 8/7 margin. An alert in
   gauge watches both gates and pages with its run-book page.

   What is left (audit 2026-12-12): a non-critical config change is applied by the vote that wins
   it a second time, which can come minutes after the proposal appears, across one validator set
   boundary (config 11: `min_wins` 2). Two Hipo rounds are at stake at a boundary, from decide
   (about 2.5 h before the round starts) to the end of the hold (about 30 h in all). So top-ups
   of up to two rounds, and of any decide before f_g is raised, can be exposed. The elector caps
   a fine at the true stake, so the extra loss per misbehaving loan is at most f × A, and with
   A ≤ L at most the loan's own exposure: at f = 1/64 and A = 1M, 15,625 GRAM. It needs the
   validators' software to follow config 40 as well; today mytonctrl votes only for the 101 GRAM
   flat fine, so a vote alone changes nothing. No on-chain rule can see proposals; closing the
   gap fully needs a standing reserve, which idles the leftover (rejected below).

5. **The deposit pricing spec is amended** (owner, 2026-12-12): its pricing rate never falls below
   the grossed floor rate. A rejected round with a large share-only top-up measures below the
   floor, and two such rounds could otherwise pull the deposit price down.

6. **No opt-in or opt-out field.** A borrower's own `max_stake` limits its top-up only above T,
   because a lower one is raised to T (the owner's 2026-12-12 decision to lend the leftover). A
   field in the bid would need a new bid op for no gain.

**Rejected:**

- *The floor on the top-up, taken from collateral if any is left.* Holders gain a little in a
  rejected round, but it brings back a floor a borrower's collateral can't pay, on a top-up it did
  not ask for, and it squeezes the seat fee, which is charged last.
- *The seat fee on the top-up, from what is left after the pool and the burn.* What is left is the
  collateral, so rivals, who can't opt out below the stake ceiling, would lose about 41 GRAM per 1M
  of top-up (50 of seat fee against about 8.9 of their net share).
- *Hipo takes the borrower's own net reward on the top-up.* About 8.9 GRAM per 1M, and it needs
  settlement to split the reward, on the non-bounceable path.
- *Leaving the leftover with the treasury.* It already rolls over to the other chain's round
  (`distribute`), and nothing earns without a validator.
- *An opt-in or opt-out bid field.* See Decision 6.
- *A built-in reserve* (always assume a proportional fine, for example 0.1%, when sizing top-ups).
  Safe with no one watching, but at 1,000 GRAM of collateral per 1M of stake, rivals at edge
  collateral get little or no top-up and most of the leftover is idle again.
- *The fine knob starting non-zero.* Starts safe and idle; the owner chose to lend the leftover now
  and raise the knob on a proposal.
- *No limit on the top-up beyond the cap.* A tiny loan could pull in up to the cap of free stake,
  and its exposure to a later proportional fine would be far above its own. A ≤ L binds no one in
  today's rounds.

**Attack checks** (today's figures: r_pool 585,938 nanoGRAM per GRAM, r_min 50 per 1M, share
1799/65535, total coins about 10.19M, stake ceiling 3.06M, minimum loan 680k):

- *A tiny L at the edge to pull in a huge free top-up.* A ≤ L: a 1 GRAM loan gets at most
  1 GRAM. Per 1M of top-up per round, the borrower nets about 8.9 GRAM, the pool about 630,
  idle 0.
- *A rejected stake with a large top-up, to pull the deposit price down.* The deposit pricing
  spec measures only loans whose take came from the reward share, so a rejected loan does not
  move the rate.
- *Election rank.* A top-up grows each loan in proportion to L, up to its cap. No one gains more
  stake without bidding more L, which pays F.
- *Stake above what the elector elects (a low signed max_factor, or a stake past 4.5 × the
  smallest elected).* It earns nothing, costs the borrower nothing, and locks pool capital until
  the hold ends. Closed by the `max_factor` check at the bid and by C ≤ T, with the gauge alert
  keeping the minimum loan under the smallest elected stake. The borrower's own L and S past the limit are as today: it pays F on L, and
  the floor m protects the pool's take on L.
- *Seat fee revenue.* About 0 change today. A rival could shrink its L to lean on free top-up,
  worth at most its current fee (about 95 to 100 GRAM per round), only in rounds with leftover, and
  A ≤ L halves how far it can go (L must stay at least half of what it wants staked).
- *Starving the other chain.* A top-up locks capital the next round's paid bids need. At
  `rounds_imbalance` 66.6% one chain can lend about 83% of the pool. The pre-auction forced top-up
  had the same reach. This is a governor setting, outside this spec.

## Changes

- `contracts/treasury.fc`
  - `accrual_room`: the new formula (Decision 2), and its comment.
  - `decide_loan_requests`: read f_g and config 17 with config 40, and use f_e; compute T, C and X
    (both calls to `accrual_room`); drop the scaling of m and F; the exact check
    of Decision 3 with P_e; store m and F unscaled; `pending_take += m`. Comments that cite the
    scaled amounts.
  - `loan_config`: append f_g uint32 after the deposit pricing spec's μ, read only if bits remain
    (0 when absent). `pack_loan_config` always writes it and every setter carries it.
  - `set_assumed_fine`: the new handler, governor any value, halter raise only (Decision 4).
  - `get_treasury_state`: append f_g after the deposit pricing spec's three values, making 39 when
    both ship.
  - The `request_loan_v2` comment that says decide keeps the check true "for the scaled amounts".
- `contracts/imports/constants.fc` (the new op), `contracts/schema.tlb`, `wrappers/Treasury.ts`
  (`sendSetAssumedFine`, the getter value), a `scripts/` governor script that sends
  `set_assumed_fine` and prints f_g from a config 40 proposal's fields (the largest branch × 8/7).
- `docs/architecture.md` (Loan economics: top-up, seat fee, the fine knob), `docs/integration.md` (what
  `min_payment` and `seat_fee` of a decided loan hold; collateral sizing no longer needs headroom),
  `graphs/` if a decide flow shows the scaling.
- `tests/`: a new `tests/LeftoverTopUp.spec.ts`, and updates to `SeatAuction.spec.ts` and the
  floors tests where they expect scaled amounts or a collateral-limited top-up. `MaxGas` and
  `MinGas` re-measured (two muldivs leave each top-up step).
- Outside this repo, before or with the upgrade: fleet-borrower (set headroom to 0 after the
  upgrade; its yield reading of stored `min_payment`/`seat_fee`), gauge, poker, the explorer
  actions (`log_loan` reports m and F), the public borrower's collateral sizing, the playbook page,
  and new gauge alerts with their run-book pages: config 40 proposals in the config contract; new
  mytonctrl and lite-client releases that change the complaint fine check; the smallest elected
  stake of the current set under the minimum loan (loan size limits spec). The alerts and pages exist before the upgrade lands.
  The rollback section of `scripts/upgrade_treasury.md` says that once a setter has written the
  appended `loan_config` fields, the live code (7cc86109) can't read them (its
  `unpack_loan_config` ends with `end_parse`, and so does its `unpack_participation`), so a rollback
  needs a migrator that strips the new fields from `loan_config` and from every participation
  (owner, 2026-12-13). It leaves each owing round's `pending_take` as stored (k, not the sum of
  floors), so deposits are priced slightly high, in stakers' favour, until those rounds settle.
  After it, the governor sets `stake_cap_floor` back to 2,500,000 (loan size limits spec). Every
  getter consumer of the deposit pricing spec's list takes 39 values.

## Invariants

- The pool's take on a loan is `min(max(m, share of the reward), reward + S)`, as today, and is
  never below what the same loan would pay with no top-up, while config 40's proportional part
  stays at or below the f_e used at decide.
- Every stored request's collateral covers `m + b_min + F + P_e(L + A + S)` after the top-up, while
  config 40 has not risen above f_e since. (Before: the scaled m′ and F′, with config 40 only.)
- A top-up never raises the fine the collateral must cover above what it covers, at the larger of
  config 40 and f_g at decide. Raising f_g limits every top-up decided after it.
- A ≤ L for every loan, and no top-up takes a stake past C.
- A borrower is never charged more seat fee than F, its bid. (Before: F′ = F scaled to L + A.)
- No capital stays idle while an accepted loan has room under its cap and the collateral limit.
  With f = 0 that means: capital is idle only when every accepted loan is at its cap. The seat fee
  auction spec's accepted line "thin collateral can leave leftover capital idle" no longer holds.
- No top-up takes a loan's total stake past C. A loan whose own L + S is already past it gets no
  top-up, with no throw.
- Settlement, the burn, the seat fee recipient and the exchange rate code are unchanged.

## Compatibility

- **Stored layout.** One field, f_g uint32, appended to `loan_config` after the deposit pricing
  spec's ρ_last, ρ_prev, μ, read only if bits remain. A `loan_config` packed by the live code reads
  f_g = 0. No change to the request or the participation record. The meaning of a decided request's
  `min_payment` and `seat_fee` changes (unscaled).
- **Requests standing at the upgrade.** No refund and no migrator: they were checked against m and
  F on L, which is all they now owe. A round decided before the upgrade keeps its scaled amounts
  and settles as stored. A decide chain must not straddle the upgrade: the bundle's guard refuses
  the upgrade while a participation is `distributing`.
- **Messages and getters.** One new governor op. `get_treasury_state` grows by one value, to 39
  with the deposit pricing fix. `get_loan_request` values 1 and 10, `log_loan` and the participation
  records in `get_treasury_state` report m and F for loans decided after the upgrade.
- **Rollout.** Ships in the one treasury upgrade with the deposit pricing fix and the loan size
  limits. Before signing, check that config 40 is still absent with no proposal for it pending
  (else seed f_g first); the stake ceiling's check is in the loan size limits spec. The upgrade
  order sets f_g = 2^32 − 1 for the upgrade round, and the governor sets it to 0 after that round
  leaves `distributing` (loan size limits spec, Rollout). After the
  upgrade, fleet-borrower drops its headroom (`topup_headroom: off`), a production config change
  that needs its own go-ahead.

## Acceptance criteria

All in `tests/LeftoverTopUp.spec.ts` unless named.

- [ ] A winner with collateral at the exact edge of the request check (S = m + b_min + F + P(L+S))
      and a cap receives its full proportional top-up up to min(L, its cap), with config 40 flat
      (f = 0). With config 40 risen since the bid so even A = 0 fails the exact check, it gets none
      and is still lent L.
- [ ] After decide, the stored `min_payment` is m and `seat_fee` is F for a loan with a top-up,
      and `pending_take` grew by m (before the deposit pricing change is applied in the same build,
      by its k).
- [ ] A round with a top-up settles positive: the pool takes `reward × (65535 − b) / 65535` of the
      full reward (above m), the seat fee recipient receives exactly F, and the borrower its share.
- [ ] A round whose stake the elector rejects: the pool takes m (on L), the seat fee is F if the
      collateral left covers it, and the top-up is returned to the pool in full.
- [ ] A request with `max_stake = 0`, or with `max_stake` above T, gets at most T − L − S of
      top-up; a request standing from before the upgrade with L + S above T gets 0 with no throw.
- [ ] Every top-up is at most L: a loan at L_min next to loans with room gets at most L_min.
- [ ] With f_e > 0: a loan whose collateral covers P_e(L + S + room_X) gets its whole room; one
      that covers less gets none and is still lent L.
- [ ] A punished round with a top-up, f or f_g > 0 at decide and a fine of P_e(L + A + S): no
      deficit, and L + A + m come back to the pool.
- [ ] With no config 40 and f_g > 0, the all-or-nothing room uses f_g; with
      config 40's part above f_g, config 40's part is used; with f_g = 2^32 − 1 no loan gets a
      top-up and the leftover stays on the treasury.
- [ ] `set_assumed_fine` from the governor stores exactly the value sent; from the halter only a
      higher value; from anyone else, or a lower value from the halter, it is refused and nothing
      changes. It reaches the next decide message, not a top-up already stored. Every other setter
      keeps f_g, and the bid check in `request_loan_v2` ignores it.
- [ ] A water-fill with three loans, one limited by collateral under f_g > 0, one by its cap and
      one by A ≤ L, leaves nothing idle while a loan has room.
- [ ] A `loan_config` packed by the live code (and one with the deposit pricing fields but not f_g)
      reads f_g = 0. `get_treasury_state` returns 39 values with f_g last (`tests/Getters.spec.ts`,
      `wrappers/Treasury.ts`).
- [ ] Config 40 raised between decide messages: the room is recomputed with it, so later loans
      get less or no top-up and none is short of coverage; a loan whose check fails even at A = 0
      is still lent L, and its share goes to the loans after it.
- [ ] With every accepted loan at its limit (its cap or A = L), the rest stays on the treasury;
      otherwise no capital is left while a loan has room (water-fill test with three loans of
      different caps).
- [ ] A request standing at the upgrade (fixture from the live 7cc86109 layout) is decided under the
      new rule without a refund.
- [ ] The tests in `SeatAuction.spec.ts` and the floors tests that expected scaled amounts or a
      collateral-limited top-up are updated to the new rule, and the rest pass unchanged.
- [ ] `MaxGas.spec.ts` and `MinGas.spec.ts` stay green, and `npm run check` passes.

## Out of scope

- The deposit pricing fix and the loan size limits (their own specs, same upgrade). The deposit
  pricing spec's floor amendment is recorded there.
- `rounds_imbalance` (a governor setting; the owner can lower it after the first rounds).
- Settlement, the burn, the reward share, the soft close, the stake floors' setters.
- fleet-borrower's headroom change (its own config change after the upgrade).

## Open questions

None. The owner answered on 2026-12-12: no floor on the top-up, read `max_stake = 0` as the
stake cap (now the stake ceiling T), no seat fee on the top-up, amend the deposit pricing spec's rate floor, no top-up
that endangers stakers, guarded by a governor fine knob starting at 0 with an alert on config 40
proposals. The audit of 2026-12-12 added A ≤ L, a cap for every bid, the max_factor rule, the
halter's raise-only right on the knob, the mytonctrl alert, and (in the deposit pricing spec)
measuring only loans whose take came from the reward share. The loan size limits spec of the same
day replaced the stake cap floor with the stake ceiling T, moved the max_factor rule to the bid,
and made the collateral room all-or-nothing.
