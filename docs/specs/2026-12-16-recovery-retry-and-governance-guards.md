# Recovery retry, fine charging and governance guards

**Status:** implemented

## Problem

An outside researcher's report of 2026-11-29 found four gaps that are still in the live treasury
(code bd1bec3c):

1. **A "no credit yet" answer is booked as a total loss.** When the treasury asks the elector for a
   stake that is still frozen, the elector answers with an error and no coins. The loan relays it as
   `recover_stake_result` with `ok?` false. The treasury parses `ok?` and never reads it, so the
   reward comes out hugely negative: the borrower's whole collateral is taken, `loan + accrue` is added
   to `deficit`, the request leaves `recovering`, and the round settles and is deleted. The stake is
   still in the elector, but `retry_recover_stakes` needs the round in `recovering`, so only the governor
   can pull it back (`send_message_to_loan`), and it then arrives unattributed. The triggers are a
   config 15 increase between `distribute` and the end of the election, an elector that unfreezes
   late, or an election that fails while config 34 still changes.
2. **The halter can delete a round with live bills.** `retry_burn_all` (governor or halter) passes any
   `start_index` to the collection. One at or past the collection's `next_item_index` makes it answer
   `last_bill_burned` straight away, and the treasury deletes the round. Every unburned unstake bill of
   that round is stranded until a code upgrade.
3. **An upgrade during a decide chain wedges the round.** Nothing on chain stops `upgrade_code` while a
   round is `distributing`. A new code that reads the in-flight state differently throws in the
   continuation, and the self-message chain cannot be restarted. The 2026-12-16 upgrade carried the
   `GuardNotDistributing` migrator for this, but each upgrade has to remember it.
4. **Notes.** `calculate_min_coins` counts a settled loan's `new_coins` twice while its round is still
   in `staked..recovering` (safe direction, but it hides a real shortfall of the same size in
   `get_surplus`). Two comments are wrong or missing (the participation count, the four-reference limit
   of `pack_participation`).
5. **A fine is paid mostly by the pool.** An elector fine (config 40: a flat 101 GRAM today) only shows
   up as a smaller reward. While the reward stays positive, the pool takes its 97.255% share of the
   smaller reward (never below `min_payment`), and the burn is a share of the borrower's smaller part.
   So the pool and the burn absorb about 97% of the fine, down to the pool floor, and the borrower pays
   the rest. At today's yield (about 630 GRAM per 1M of stake) and floor (570 per 1M lent) the pool can
   lose up to about 43 GRAM per 1M lent per fined loan. The collateral already covers one fine:
   `request_loan` requires `stake_amount >= min_payment + min_burn + seat_fee + max_punishment`. No loan
   was fined in the 22 rounds from 2026-11-24 to 2026-12-18 (fleet-borrower's repayment logs).
6. **The stake ceiling has no margin.** The ceiling is `min(min_loan × max_stake_factor, config 17
   max_stake)` (`stake_ceiling`), 700,000 × 4.5 = 3,150,000 GRAM today. The elector uses at most
   `max_stake_factor` times the smallest elected stake for any one validator and hands the rest back
   unrewarded. So as soon as one validator with less than the minimum loan is elected, a loan at the
   ceiling is partly elected. About 662,000 GRAM was electable on 2026-12-18. A partly elected loan
   earns less, is still booked as a loss if recovered early (an accepted residual, see Open
   questions), and would pay the fine charge.

## In plain terms

When a validation round ends, the treasury asks the network's elector to give back each loan's stake.
If it asks a little too early, the elector says "nothing to give yet". Today the treasury takes that
answer as "the stake is gone": it books the whole loan as a loss, keeps the borrower's collateral, and
closes the round. The coins are not really lost, they are still waiting in the elector, but getting
them back needs the multisig and manual refunds. With this change, a "nothing to give yet" answer puts
the loan back on the list of stakes to recover, and the round stays open. The halter or the governor
then asks again later. If a stake is ever truly gone (the network confiscated all of it), the governor
can tell the treasury to stop waiting for that round, and from then on a "nothing to give" answer is
booked as a loss, exactly as today.

The treasury also starts using the larger of the stored and the current stake hold time when a round
moves on, so a network change to that time during a round no longer makes it ask too early.

When a borrower is fined, the borrower now pays the fine out of its collateral, and the pool's take
and the burn stay what they would have been without the fine. The treasury cannot see a fine
directly, so it compares each loan with the round's other loans: the elector pays every validator in
a round the same reward per coin of stake, so a loan that earned clearly less was fined. The
comparison uses what the elector itself paid each loan, which a new loan contract reports, so nobody
can tilt it by sending coins to a loan. To make the comparison, the treasury holds each answer until the round's last loan is back (normally the same few
minutes), then settles them all together. The extra charge is never more than one network fine, the
amount the collateral is already sized for. A round with a single loan, or where every loan earned
the same, settles exactly as today.

The treasury also gets a stored maximum stake beside the minimum loan. Today the largest stake follows
from the minimum loan (4.5 times it), so a loan at the top is fully used only while every elected
validator has at least the minimum loan. With a stored maximum of 3,000,000 GRAM, the planned first
value, a loan is fully used as long as the smallest elected validator has at least 667,000 GRAM. That
margin is tight (about 662,000 GRAM was electable on 2026-12-18), so the range is reviewed weekly. No
loan of the last six rounds staked more than 2,210,000 GRAM, so 3,000,000 would have changed nothing
in them. The halter, as well as the multisig, may set both the minimum loan and the maximum stake to
any range, so the weekly review needs no multisig.

Two governance tools get tighter. Only the governor (the multisig) may restart a round's bill burning
from a chosen bill, because a wrong starting point skips bills for good. And the treasury itself
refuses a code upgrade while a round is in the middle of handing out loans, unless that round's
validation period has already started (then the round is stuck anyway, and an upgrade is how it gets
repaired).

Nothing changes for stakers or depositors in a normal round. Borrowers get the same amounts, but
their collateral comes back when the round's last loan is back, not when their own is. Integrators see one new
governor message and one governance message that the halter may no longer send. The main risk is the
new retry path: if it put back a loan that had in fact settled, the treasury could settle it twice. The
design below allows a put-back only for an answer that carries less than the loan's principal and says
"error", and the acceptance criteria test both orders of a duplicate answer.

Decisions taken with Behrang on 2026-12-16: retry with no time limit plus a governor op to give up;
`retry_burn_all` governor only; include the config 15 re-read. Decided on 2026-12-19: charge fines
against the round's own yield, leave the pool floor at 570, add a stored maximum stake on the whole
stake, let the halter set both limits to any range (withdrawn 2026-12-21, see Decision 12), start at 700,000 to 3,000,000 and review weekly,
accept the two leftover cases of a partly elected loan, and let a waiting loan hold the round's
payouts until the governor decides. No decisions are open.

## Definitions

**Concepts**

- **Principal**: `loan_amount + accrue_amount` of a request, the pool's coins in the stake.
- **No-credit answer**: a `recover_stake_result` with `ok?` false whose incoming value is below the
  principal. The elector's `recover_stake` error (`0xfffffffe`) produces it, and so does a bounced
  `recover_stake`. An instant rejection of a new stake (`new_stake_error`) also has `ok?` false, but it
  carries the whole stake back, so it is not a no-credit answer.
- **Put back**: the request moves to `staked` of the same round, which stays `recovering`. Nothing is
  booked.
- **Given up**: a round whose `stake_held_until` the governor set to 1 with `settle_lost_loans`. In a
  given-up round a no-credit answer settles as today. The field is free for this use: once a round is
  `recovering`, the treasury reads it only in `send_message_to_loan`, and 1 passes that check. 1, not 0:
  fleet-borrower skips a round whose `stake_held_until` is 0 when it counts coins still lent out, and the
  `TreasuryRoundStuck` alert ignores a 0, so a 0 would hide a round that has not settled. With 1 both
  keep counting and alerting on it.
- **Wedged**: a round left in `distributing` after its own `round_since`. Its decide chain can no
  longer reach the election.
- **Parked answer**: a `recover_stake_result` that arrived while its round is `recovering` and was not
  put back. The treasury records it and pays nothing yet. It is stored in the round's `accrued`
  dictionary (borrower address to the incoming value and the elector value, two `Coins`), which decide
  always leaves empty and which no reader parses. The request stays in `recovering`, so getters and
  readers still show the loan.
- **Batch settlement**: settling every parked answer of a round together, once no answer is
  outstanding.
- **Elector value**: what the elector paid out of the loan's credit, as the new loan code (Decision 11)
  reports it in `recover_stake_result`: the value of the elector's answer less the value the loan sent
  with `recover_stake`, never below 0. That is the credit (the frozen stake and its bonus, less any
  fine) less the elector's own gas. The stake is exactly what the treasury sent, and coins sent to the
  loan by anyone else, before or after it is deployed, or attached to a manual pull, are not in it, so
  nobody but the elector can move it. A loan of the old code has none.
- **Elected loan**: a parked answer with an elector value whose elector reward (the elector value less
  the stake base) exceeds `fee::new_stake_confirmation` (1 GRAM). An unelected loan's elector reward is
  about zero or below, an elected one's is hundreds of GRAM.
- **Reference yield**: the highest elector reward per coin of stake among a round's elected loans.
- **Reference loan**: the loan that has the reference yield (the lowest address on a tie).
- **Maximum stake**: a stored upper limit on a loan's whole stake (loan, top-up and collateral), in
  whole GRAM, 0 for none. It sits in the slot of `auction_floors` that held the retired
  `stake_cap_floor`. Called `max_stake_limit` in the code, so it is not confused with a request's
  `max_stake` (the borrower's own cap).
- **Fine charge**: what a loan's elector reward fell short of the reference yield, charged to its
  collateral.

**Formula parameters**

| Symbol | Meaning | Unit | Rounding / range |
|---|---|---|---|
| L | `loan_amount + accrue_amount` of the loan | nanoGRAM | stored |
| C | `stake_amount`, the collateral | nanoGRAM | stored |
| B | stake base, L + C | nanoGRAM | exact |
| R | reward, incoming − L − C − `recover_stake_fee` (all coins, as today) | nanoGRAM | may be negative |
| V | elector value (Definitions) | nanoGRAM | as reported |
| E | elector reward, V − B | nanoGRAM | may be negative |
| K | `fee::new_stake_confirmation` | nanoGRAM | 1 GRAM |
| y | a loan's yield, E · 10⁹ / B, elected loans only | nanoGRAM per GRAM of stake | floor |
| Y | reference yield, the largest y of the round | nanoGRAM per GRAM | exact |
| G | gap, Y · B / 10⁹ − E | nanoGRAM | floor of the product |
| T | tolerance, 2 GRAM + B / 10⁶ (2 GRAM plus 1 per 1M) | nanoGRAM | floor |
| P | `max_recommended_punishment_for_validator_misbehaviour(B)`, config 40 at settlement | nanoGRAM | as the function rounds |
| F | fine charge: min(G, P) when G > T and the loan is elected, else 0 | nanoGRAM | exact |
| s | `borrower_reward_share` | out of 65535 | stored |
| m | `min_payment` | nanoGRAM | stored |

E holds the same small constant for every loan of a round: the elector keeps 1 GRAM of each stake and
returns it as the `new_stake` confirmation, the stake leg's fees are equal because every loan gets the
same `proxy_new_stake` value and sends messages of the same size, and the recover leg's sent value
cancels, leaving its fees, which are equal too. Divided by B it differs between loans by at
most about 1 GRAM, which T covers.

## Decision

1. **Put back on a no-credit answer.** In `recover_stake_result`, after the request is found in
   `recovering` or `staked` and before anything is booked: if `ok?` is false, the incoming value is
   below the principal, and the round is not given up, put the request back in `staked`, store the
   round, and send the whole incoming value back to the loan as a plain `top_up` (non-bounceable,
   `send::ignore_errors`, its forward fee out of the value; nothing is sent when the value is 0). The
   treasury keeps none of it (amended 2026-12-20, see *Who pays for a retry* below). `size`, `pending_take`, `total_request_fees`,
   `deficit`, `total_coins` and the measured rate stay as they are. No `loan_result`, no burn, no seat
   fee, no `take_profit`, no log. Otherwise the code runs as today.
   *How it ends*: pack the round and `return`, so `recv_internal` saves it. Not `throw(0)`: that skips
   `save_data()`, and the request would stay in `recovering`, where no retry reaches it. Not the
   fall-through to `raw_reserve` and `take_profit`: that sends the value to the governor.
   *Why the value goes back to the loan*: it is the loan's whole balance (loan.fc relays
   `send::unreserved_balance`), which holds the elector's 1 GRAM `new_stake` confirmation and what is
   left of the stake-path gas. A first-time recovery counts all of it in the borrower's reward. Kept by
   the treasury, about 1 GRAM per put-back would move from the borrower to surplus, and a retry's answer
   would carry only what is left of `recover_stake_fee`, a thin margin for the gas of
   `recover_stake_result`, which has no `accept_message`. Sent back, the next answer carries it again,
   less the forward fee and the loan's gas of the `top_up`.
   *Who pays for a retry* (amended 2026-12-20, owner's approval): `retry_recover_stakes`, from the halter
   or the governor, must carry at least `size × (recover_stake_fee + compute fee of gas::recover_stakes +
   gas::recover_stake_result) + max_gas_fee()`, read from the round's `size` (every loan in `staked` and
   every one still in flight, never fewer than the loans resent), or it is refused with
   `err::insufficient_fee` (101) and bounces. The value stays on the balance and pays for the sends, so
   `recover_stakes` does not change, and what is not spent stays as surplus. A new getter
   `get_retry_recover_stakes_fee(round_since)` returns the amount; `scripts/retryRecoverStakes.ts` attaches
   it plus 0.05 GRAM. The first recovery, from `finish_participation`, is paid by the requests' prepaid fees
   as before, and `settle_lost_loans` (governor, one pass) is not charged. The first attempt's
   `recover_stake_fee` is taken back by the one fee that settlement subtracts from the reward, and each
   retry pays for itself, so a put-back keeps nothing. What each retry's fee leaves unspent comes back in
   the loan's answer and goes to the loan, so a retried borrower ends up slightly better off than a
   first-time one, by less than one fee per retry.
   *Why not keep `min(incoming, recover_stake_fee)`* (the 2026-12-19 rule): the retry was paid from the
   treasury's balance, and once the loan's 1 GRAM confirmation was spent (about 5 put-backs) each answer
   brought back only about 0.155 GRAM, so every retry cost surplus about 0.126 GRAM per put-back loan
   while the halter paid about 0.02 (40 retries of a two-loan round: 8.73 GRAM from the treasury, 0.81
   from the halter, with no cap). The loan's balance also reached 0, and a loan with no balance cannot pay
   storage: at about 0.0156 GRAM a day for a loan of the 2026-12 code, it froze at 0.1 GRAM of debt after
   about 6 days, the next `proxy_recover_stake` bounced, the treasury's `on_bounce` accepted it silently,
   and the loan sat in `recovering` holding the round's batch (reproduced in the sandbox at 7 days).
   *Rejected*: a minimum interval between retries per round. It slows the drain but does not cap it, and
   the loan's balance still empties.
   *Who may pull* (amended 2026-12-20, owner's approval): `send_message_to_loan` is governor only, in every
   state. A pull of a loan whose stake the elector still holds answers with no credit, and in a `held` or
   `recovering` round that answer is put back, so the loan pays the `top_up`'s forward fee and gas out of
   its own balance (about 0.046 GRAM a pull). About 40 cheap halter pulls of 0.12 GRAM would empty it, and
   the loan would freeze as above. The halter keeps `finish_participation` in `held` and the paid
   `retry_recover_stakes` in `recovering`, which do the same job without the drain.
   *Rejected*: refusing the halter in `recovering` only (the 2026-12-20 first fix). A no-credit answer is
   put back in `held` too, so the halter could still drain the loan there.
   *Why the incoming value is checked as well as `ok?`*: an instant rejection has `ok?` false and the
   whole stake attached, and must settle as today.
   *Why no time limit (Behrang)*: a failed election can keep stakes frozen for days, and a booked loss
   is the outcome this fix exists to avoid. The cost of waiting is that later rounds' bills wait too,
   and the governor can release them with `retry_burn_all` or give the round up.
2. **New governor op `settle_lost_loans`** (`query_id:uint64 round_since:uint32`). Governor only, round
   must be `recovering`. Sets the round's `stake_held_until` to 1 and starts `recover_stakes` for it,
   so every loan still in `staked` is asked once more. A loan with credit then settles normally, and a
   no-credit answer settles as a loss as today. It stores the round before it sends (no `throw(0)`
   before the round is saved, unlike `retry_recover_stakes`, whose model it follows otherwise).
   The treasury cannot see the elector, so the guard against giving up too early is in the script:
   `settleLostLoans.ts` reads each put-back loan's pending credit from the elector
   (`compute_returned_stake`) and the elector's past elections, and refuses while any loan of the round
   has credit or the round's election still holds frozen stakes.
   *Rejected*: a per-loan op (more code, and a round with one lost stake is rare enough that asking the
   others once more costs nothing); a new stored flag (a layout change and a migrator, for one bit).
3. **Config 15 re-read in `vset_changed`.** Before it computes `stake_held_until`, it sets
   `stake_held_for = max(stored stake_held_for, config 15 stake_held_for)` and stores that value. The
   config read goes before `accept_message` on this external path.
4. **`retry_burn_all` is governor only.** The halter loses it. The run-book already says nobody forces
   that burn out of order, the halter included. *Rejected*: counting bills in the treasury (layout change
   and gas on every unstake and burn) and a collection guard (protects only rounds created after it).
5. **Upgrade guard in `upgrade_code`.** Before `set_code`, walk `participations` and refuse
   (`err::deciding_loans`) if any round is `distributing` and `now() < round_since` of that round. A
   wedged round does not block the upgrade that repairs it. The walk covers at most 8 rounds.
   *Not covered*: `distribute`'s too-late branch, which refunds every request of a round whose
   `participate_in_election` came after `round_since`, runs its chain in `distributing` after
   `round_since`. The upgrade run-book's check that no round is `distributing` stays for that case.
6. **No change to `total_recovered`** for the double count: poker, the sdk, both borrowers, gauge, the
   MCP server and `log_finish` readers all read it. A comment at `calculate_min_coins` and the
   `get_surplus` doc says that mid-round surplus is low by the rewards already booked.
7. **Comments.** At the participation count: up to 8 rounds are allowed (the comment says 7; MaxGas
   already tests 8). At `pack_participation`: at most four of the seven dictionaries may be non-empty
   in any stored state, and why that holds, naming `accrued` as the third one while a round is
   `recovering` (Decision 8).
8. **Park, then settle the round in one batch.** In `recover_stake_result`, first, before the put-back
   check of Decision 1: if the borrower is already in `accrued`, keep the coins and change nothing
   (`throw(0)`, as an unattributed answer does today). Then the put-back check. Then, if the round is
   `recovering`, park the answer instead of settling it. Test the state, not the dictionary: a retried
   put-back answers from `staked`.
   - Park: `accrued[borrower] = (incoming, elector value)`, the elector value 0 for a loan of the old
     code. The request stays in `recovering`. `size -= 1` and the `total_request_fees` release run as
     today. `pending_take` is not touched at park: it is released in the batch, in the same
     transaction that adds the loan's `new_coins` to `total_coins`, as the live code does in one
     transaction. Otherwise deposits made while answers are parked would mint at a pool value missing
     those loans' take.
   - Reserve at park: let `returned = min(incoming, L)`. Add `returned` to `total_recovered` and
     `incoming − returned` to `total_borrowers_stake`, so the parked collateral and reward are neither
     lent out (`available_now`) nor shown as surplus (`calculate_min_coins`). `returned` depends only on
     stored values, so the batch recomputes the same number even if config 20 or 21 changed meanwhile.
     No send, no `raw_reserve`, no `take_profit`, no log.
   - Reserve at settlement: compute the live code's `reserve_amount` for the loan, then
     `total_recovered += reserve_amount − returned` (signed: it is negative when the loss branch reserves
     less than the principal) and `total_borrowers_stake −= incoming − returned`.
   - An answer that arrives while the round is `staked` or `validating` (the elector's instant
     rejection) or `held` (a governor pull with `send_message_to_loan`) settles at once, as
     today, with no charge. The instant rejection's principal is then not held, and a manual pull is the
     governor's own repair path.
   - When `staked` is empty and `size` is 0, the same transaction sends the first `settle_parked_loans`
     (self only, `max_gas_fee()` with `send::pay_gas_separately`, as the decide chain sends its
     continuations). The batch's gas comes from the treasury's balance, which the leftover of each
     loan's `recover_stake_fee` has raised.
   - `settle_parked_loans` (`query_id:uint64 round_since:uint32 cursor:uint256`) refuses unless the round
     is `recovering`, `staked` is empty, `size` is 0 and `accrued` is non-empty, so a stray or second chain
     message does nothing once the round is done. There is no scan phase (decided 2026-12-21): Y is kept
     in the participation record as `reference_yield`, a running maximum that `recover_stake_result`
     updates as each answer parks, by the rule above (an elected loan only). The batch settles parked
     loans in address order while `gas_consumed() < soft_gas_limit` and a
     `remain` counter allows (5 actions per loan: `loan_result`, burn, seat fee, `log_repayment`,
     `log_deficit`; plus `take_profit`, the continuation and up to 8 `burn_all` that
     `burn_ready_participations` can send, within 255), and sends the next message.
     The batch walks `accrued` with a forward cursor (`udict_get_nexteq?`), not by deleting the minimum;
     if nothing is found at or after the cursor while `accrued` is non-empty (no answer parks while the
     batch runs, so this is a safety net), it takes the lowest address. Settling a loan deletes it from `accrued` and
     `recovering`, releases its pending take, books it as the live code does with the charge of
     Decision 9, emits `log_repayment` (and `log_deficit` for a loss), and sends `loan_result`, the burn
     and the seat fee with explicit amounts. Each message ends with one `take_profit` carrying the
     governance fees of the loans it settled, plus the seat fees of those loans when no seat fee
     recipient is set (the live code sends those to the governor too; decided 2026-12-20), when the
     sum is above 0. There is no sweep of the
     unreserved balance. After the last loan the existing settled check, `settle_measured_rates` and
     `burn_ready_participations` run.
   - A restart (Decision 10) starts from the lowest address and reads the same stored Y, so it charges
     the same fines. The reference loan's own gap is 0, so nothing skips it or settles it last.
     *Rejected* (decided 2026-12-21): a phase 0 scan of `accrued` for Y, with the reference loan kept for
     last so that a restart finds the same Y. It needed no layout change but looped over every loan once
     more. The record carries a 64-bit tail instead.
   - A put-back loan sits in `staked`, so it holds the round's batch until it is retried or given up.
     A given-up loss parks and settles in the batch with no charge.
   *Why every answer parks* (rejected: parking only answers below the recent measured rate by a band):
   that needs the same parking, batch and retry code, plus a stored running maximum, and a fine on a
   large loan in a strong round could pass under the band.
   *Why `accrued`* (rejected: a new dictionary in the participation tail, or an amount added to the
   request record): poker's `ParseParticipation` rejects extra tail bits or references, and gauge's
   `LoadRequest` rejects extra request bits. After decide only `staked` and `recovering` are
   non-empty, so with `accrued` a recovering round holds three references, within four.
9. **The fine charge.** In the batch, for each elected loan compute F (Formula parameters), then split
   the adjusted reward R + F exactly as today's positive branch splits R:
   - pool take: min(max(m, (R + F) · (65535 − s) / 65535), R + C), floor division (the floor m is waived
     for a fully charged answer, see *Who pays the floor* below);
   - burn base: (R + F) · s / 65535, so the burn is what it would have been without the fine;
   - the borrower bears the charge: its return is C + R − pool take − burn − seat fee, each step clamped
     as today, so it never goes negative;
   - the measured-loan test uses R + F, so a fined loan measures the round's real yield.
   A loan that is not elected, a loan of the old code, a negative reward and a no-credit loss get F = 0
   and settle exactly as today. With one elected loan, or with every loan earning alike, F is 0 for
   all.
   *Why the elector value and not the reward*: the loan accepts `top_up` from anyone and relays its whole
   balance, so the reward R can be raised by anyone. Both audits showed that about 26 GRAM sent to a
   small loan would lift a reward-based reference enough to charge every large loan a full fine. The
   elector value moves only with the elector's credit. Coins sent to the loan still count in R, and the
   pool takes about 97% of them, as today.
   *Why the tolerance*: unfined loans of one round differed by at most 0.4 GRAM per 1M of stake in the
   22 rounds above, measured on the whole reward. Replayed with the 1 GRAM offset taken off, the
   largest gap was 13% of T, so no loan would have been charged. The elector value leaves out the gas
   leftovers that differ between loans, so it should spread less. Above T the whole gap is charged, so
   a fined borrower pays the fine plus at most the noise of the maximum (about 1 GRAM).
   *Why the cap at one fine*: a real fine is at most P, and the collateral covers one fine by
   `request_loan`'s check and decide's `accrual_room`. Two fines on one loan in one round would leave
   the second shared as today.
   *Who pays the floor (decided 2026-12-21).* The pool floor m is no longer a governor constant: request_loan_v2
   snapshots `m = muldivc(floor_rate, L, one_gram)` with `floor_rate = muldivc(max(last_measured_rate,
   previous_measured_rate), 65535 − s, 65535)`, the pool's take of the higher of the last two measured rates on
   the loan in two rounded-up steps, 0 with no history. Index 34 returns `floor_rate`, so a reader's
   `ceil(index 34 × L / 1e9)` equals `m` exactly. The batch
   waives m only for a *fully charged* answer: R ≥ 0, elector reward above `fee::new_stake_confirmation`
   (the charge's own election rule) and gap G ≤ the tolerance or G ≤ one fine, where G is the reference
   yield on the stake less the loan's elector reward. Such a loan's pool take is
   min(max(share of (R + F), ceil(0.9 × m)), R + C): no floor, but a bound of nine tenths of it (owner decision
   2026-12-21, from the money audit: a fined loan that sets the reference yield would otherwise hand the pool
   about 97% of the fine). Only a waived answer is measured, when its take passes
   `fee::new_stake_confirmation`. Every other answer keeps today's take formula and is never measured, so a
   gift to an unelected loan's contract or a large share-only top-up cannot move the rates: an elected loan whose gap passed one fine (partly elected, or
   fined more than once, so the capped charge understates what the stake should have earned), an unelected
   loan, an instant rejection, a no-credit given-up loss, a negative reward (the loss branch), every answer
   settled at once (instant rejection, the governor's pull in `held`), and every loan of the older code, which
   settles exactly as the live code settles it, with the m it was bid with. `loan_settlement` takes a
   `floor_waived?` flag; the at-once path passes false. The floor trap does not come back: the reference loan
   and every loan within one fine of it never pay the floor and are always measured, so the measured rate can
   fall with the network's yield. `settle_measured_rates` also caps the fall: the new rate is at least
   ceil(0.9 × max(last, previous)) when that base is above 0, mirroring the 5/4 rise cap, so a rate rises at
   most 25% and falls at most 10% per settlement, which bounds a top-up-weighted drag and is why the nine tenths
   bound cannot trap the rate.
   *Rejected for the floor*: charging an unelected loan the round's reference yield instead (the charge is
   capped at one network fine, flat 101 GRAM for a 1.15M stake on mainnet, so a borrower could sit out for
   about 101 GRAM plus the seat fee against the pool's loss of about 615, and a round with no elected Hipo
   loan has no reference at all); parking instant rejections until the batch (locks the collateral about 1.5
   rounds and adds parking while the round is staked); a measured floor on every loan (if the yield falls
   below it, elected loans pay the floor, fail the measured test, and the rate never comes down); keeping the
   governor floor (needs hand updates, and a stale floor above the yield has the same trap).
   *Accepted residual (owner decision 2026-12-22, after the money audit's re-check):* one borrower holding
   every elected Hipo loan in every round, fined each round, still lowers the measured rate by up to 10% a
   settlement. From the third settlement the nine tenths bound falls below the fined share, and the pool then
   takes about 98 GRAM less per loan per round at one fine. The contract cannot tell this from a real fall in
   the network's yield: the reference yield is the round's best answer, a fined one here, so every loan looks
   fully charged. One honest elected loan from anyone else resets the reference. The response is off-chain:
   an alert when the measured rate falls two settlements in a row, or more than 15% over a few settlements,
   and the governor resets both rates with `set_deposit_pricing`. *Rejected*: measuring only answers with no
   fine charge (the fined loans are measured against their own best answer, so it changes nothing here); a
   governor-set lower limit on the floor (brings back the constant Decision 13 removed).
   *Rejected*: the whole reward as the reference (anyone can raise it, see above); a cap on Y from the
   recent measured rate (round-to-round variance of about 2.5% lets an attacker still reach about one
   fine on a large loan); the second-highest yield (misses a fine in a two-loan round, and only doubles
   an attacker's cost); the recent measured rate as the reference (cannot tell a fine from a weak
   round); raising the pool floor (narrows the exposure but keeps it).
10. **`retry_settle_parked`** (`query_id:uint64 round_since:uint32`), halter or governor, under the same
   conditions as `settle_parked_loans`: starts the chain again from the lowest address. No later answer
   restarts a batch whose chain stopped. A restart while a chain is still running is harmless: both read
   the same stored Y, each loan is deleted in the message that settles it, and the message that finds
   `accrued` empty does nothing.
11. **A new loan code that reports the elector value.** For rounds whose `round_since` is after the
   upgrade, `loan_codes` gets a new code (the old code stays for older rounds, which settle with F = 0):
   - `proxy_new_stake` sends `new_stake` with `send::remaining_value` (the value the treasury's message
     carried, less the loan's gas), not the whole balance. Coins sent to the loan's address before it
     is deployed then stay in the loan and reach the treasury in R, not in the stake.
   - `proxy_recover_stake` sends `recover_stake` with `send::remaining_value`, so its gas and forward
     fee come out of the value and never out of the loan's balance, and puts the incoming message's
     value in the query id. The elector echoes the query id and answers with the credit plus what is
     left of the sent value (mode 64; `wrappers/elector-test/elector-code.fc` `recover_stake`). The
     answer less the query id is then the credit less the loan's and the elector's fees, which are the
     same for every loan, and whatever the governor's `send_message_to_loan` attaches cancels
     out. *Rejected*: sending the exact value with `send::pay_gas_separately`. The loan's balance would
     pay the fees, each put-back cycle would drain it by the cycle's gas, and after some tens of
     retries the send would fail silently and hold the whole round's batch.
   - `recover_stake_handler` appends `elector_value:Coins` to `recover_stake_result`: for a
     `recover_stake_ok` or `recover_stake_error` answer (a bounce included) the answer's value less its
     query id, clamped at 0; for a `new_stake` answer 0 (those settle at once with no charge). It then
     relays the whole balance as today. The result's query id is the one the elector echoed, which the
     treasury only passes on to its sends and logs. The treasury reads `elector_value` while bits
     remain, so an answer from an old loan reads as having none.
   - Everything else in the loan is unchanged. The loan's address changes with its code, which readers
     already take from `get_loan_address`.
   *Complaint rewards*: the elector credits a complaint's reward to the complaint's sender
   (`reward_addr = src_addr`, elector-code.fc:479), and a loan sends no complaints, so they cannot reach
   a loan's credit. Checked on 2026-12-19 against the mainnet elector (code hash 6217f872…): its
   disassembly matches ton-blockchain/ton `crypto/smartcont/elector-code.fc` as of commit 040df63
   instruction for instruction (one constant fold differs, from an older FunC), and that source sets
   `reward_addr = src_addr`, answers `recover_stake` with mode 64 echoing the query id, and stakes the
   value less 1 GRAM.

12. **A stored maximum stake.** `stake_ceiling` becomes `min(min_loan × max_stake_factor, config 17
   max_stake, max_stake_limit × one_gram)`, with `max_stake_limit` 0 meaning no stored limit, which is
   the live value, so nothing changes until it is set. Every place that uses the ceiling (request_loan's
   check, decide's top-up room, the two setters' checks) uses the new value. The tail fill does not
   check the ceiling and keeps not checking it: refusing standing bids above a cut ceiling is the decoy
   problem that docs/specs/2026-12-12-loan-size-limits.md, Decision 2, avoids. Index 30 of the getter
   returns the stored limit, not the computed ceiling. Settlement never reads either limit, so a decided
   loan cannot change.
   - Storage: the low 32 bits of `auction_floors`, the retired `stake_cap_floor`, never read
     since the 2026-12-11 upgrade. Only `set_auction_floors_v2` wrote 0 there; `set_min_loan` kept the
     old bits, so the slot can hold an old value (the live-state test fixture holds 2,500,000). Mainnet
     reads 0 today (checked 2026-12-19). The pre-upgrade checks confirm index 30 is still 0, because a
     non-zero value would become a maximum stake at the upgrade. No layout change, and the getter keeps its 39 values: index 30
     now reads as the maximum stake.
   - New op `set_loan_limits` (`query_id:uint64 min_loan:uint32 max_stake_limit:uint32`), **governor only
     (decided 2026-12-21; the halter is refused with `err::access_denied`)**, sets both to any values that
     pass the checks below. It replaces `set_min_loan` and `set_auction_floors_v2`, which the router no
     longer accepts (refused with `err::invalid_op`, like the older `set_auction_floors`), so there is one way
     to move the limits. (Decided 2026-12-19 that the halter sets both; withdrawn 2026-12-21, once the pool
     floor had no op of its own and the owner chose the smaller halter power.) It writes
     `auction_floors = ((auction_floors >> 64) << 64) + (min_loan << 32) + max_stake_limit`: the top 24 bits
     (the old pool floor rate) stay as they are.
   - Checks: `min_loan` above 0; `max_stake_limit` 0 or `max_stake_limit × 10 ≥ min_loan ×
     11` (a typo such as 3000 for 3,000,000 would refuse every bid); the resulting ceiling at least
     `config_min_stake + fee::new_stake_confirmation`. Every check compares the message's new values
     with each other, never with the stored ones, so one message can move both limits down together.
   - Timing: any change of either limit is refused from the close until the round starts, because it would
     change who is lent or how the top-ups fall at decide. A "change" is a value that differs from the
     stored one. Before the close any change is accepted. (The halter's rule, no lowering of the minimum
     while the upcoming round has a standing bid, went with the halter's access on 2026-12-21.) A bid
     standing above a lowered ceiling is treated as today after a cut of the ceiling: lent at its own size
     if it fits, with no top-up (docs/specs/2026-12-12-loan-size-limits.md, Decision 2). A bid standing
     below a raised minimum is treated as after today's raise.
   - (Written for the halter's access, which the owner withdrew on 2026-12-21; the same values are the
     governor's to set and the residuals stand.) What a wrong or hostile value can do, for the round it
     lands before (the governor can undo it until the close, but not a change made just before the close):
     - refuse every bid (also possible today, by raising the minimum or with `set_stopped`);
     - leave pool coins unlent by lowering the maximum, which shrinks the top-ups (also possible today
       with `set_assumed_fine`);
     - let in small loans that may not be elected, which then pay only the pool floor;
     - set a range whose top is above 4.5 times the smallest elected stake, by raising the minimum
       above that stake, by raising the maximum, or by setting it back to 0. Part of a top loan then
       earns nothing: the pool loses that part's reward, the borrower pays the fine charge for it, at
       most one fine (101 GRAM today), and if that loan is recovered too early it is booked as a loss
       that the governor repairs by hand. These are the accepted residuals, which a halter value can
       make more likely;
     - lower the minimum at the round's start, let a small bid land, then raise the minimum back (a
       raise is allowed with bids standing): the small bid stays and is lent whole below the minimum.
       If the elector elects it, it lowers the elector's limit for every validator, and top loans are
       partly elected, the accepted residual above. A plain lower-then-raise review can do the same, so
       the weekly review raises the minimum only before the round's first bid, or accepts this.
       *Rejected*: refusing a raise while a standing bid is below the new minimum (a walk over up to
       100 bids, and any small bid could then veto a raise);
     - with a colluding bidder, raise the minimum just before the close so that a higher-ranked rival's
       tail fill is refused and a smaller bid is lent whole: the rank-inversion residual accepted on
       2026-12-14, now also reachable by the halter on purpose (the pool loses about 9 to 20 GRAM, Hipo
       the seat-fee difference, the rival its round).
     It cannot move pool principal or change a loan already decided. A halter value costs borrowers
     coins only on a partly elected loan, through the fine charge and the pool floor on the part that
     earns nothing. (A governor lowering of the minimum with bids standing can still force a fill too
     small to be elected, as the live code allows.) The governor corrects any value for the next
     round. A gauge alert on a limit change within a few hours of the close is a follow-up in
     `operation`, not part of this change.
   - Governor orders: `scripts/setLoanLimits.ts` shows the stored index 29 and 30, and the run-book's
     "re-read before the last signature" rule covers both, so a stale multisig order does not silently
     undo a later change of the limits (a maximum of 0 brings the 3,150,000 ceiling back).
   - **Storage (decided 2026-12-21):** `auction_floors` keeps its layout. The new code never reads its top 24
     bits, and `set_loan_limits` keeps them, so a rollback to `bd1bec3c` finds the floor the multisig last set
     (570,000 on mainnet) and needs no migrator change.
   - **Decision 13 (decided 2026-12-21): no governor pool floor.** See *Who pays the floor* in Decision 9
     for the floor itself. The rest of the change: `grossed_floor_rate` goes. `distribute`'s
     `pricing_rate = min(rate::max, ceil(max(last, previous) × (65535 + margin) / 65535))`;
     `settle_measured_rates` caps a new rate at 1.25 × max(last, previous), and with no history (both 0) there
     is no cap, as the code already does when the base is 0. A treasury with no measured history has floor 0
     and pricing rate 0 (a testnet or a fresh deploy only). Index 34 of `get_treasury_state` keeps its place
     and returns `muldivc(max(last, previous), 65535 − reward_share, 65535)`, so the tuple length does not
     change, and a reader that sizes collateral as `ceil(index 34 × loan / 10^9)` gets at least the contract's
     floor. The floor moves when a round settles, which can be while bids for a later round are open: a rise
     is at most 25%, and a thin-collateral bid in flight across a settlement can fail the collateral check
     (refused and bounced, no loss). Borrowers re-read index 34 before each bid; fleet-borrower already waits
     for the settlement before its first request. At the rates of 2026-12-21 (index 35 = 628,060, index 36 =
     632,675, borrower share about 2.745%) the floor is about 615 GRAM per 1M lent, against 570 by hand. A
     borrower who sits out pays about the pool's take on its whole stake's yield per GRAM lent, about 35%
     above its own expected take at today's collateral mix; validating always beats sitting out. An instant
     rejection costs about 523 GRAM per 850k instead of 484.5. The measured rate counts the collateral's
     reward, so a thin-collateral loan that sits out pays a little above its own expected take (accepted).
   *Why the whole stake and not the loan*: the elector compares whole stakes, and the ceiling already
   counts loan and collateral; the top-up room fills up to it.
   *Why keep the factor term*: if `max_stake_factor` ever falls, `min_loan × max_stake_factor` still
   protects a loan at the top without a governance action.
   *Rejected*: a ceiling the treasury computes from the last election's smallest stake (the treasury
   cannot read the elector's stakes); raising the minimum loan instead (it prices every seat, and the
   margin it buys is a side effect).

## Changes

- `contracts/treasury.fc`: the put-back branch in `recover_stake_result`; the sender-paid check in
  `retry_recover_stakes` and the getter `get_retry_recover_stakes_fee`; `send_message_to_loan` governor only; `settle_lost_loans` and its
  route; the `max` in `vset_changed`; `retry_burn_all` drops the halter; the guard in `upgrade_code`;
  the comments of Decisions 6 and 7.
- `contracts/treasury.fc`, for fines: the park branch and the duplicate guard in `recover_stake_result`;
  `settle_parked_loans` with the reference yield and the charge; `retry_settle_parked`;
  `get_loan_request` reads `rejected`, `accepted` and `accrued` only while the round is `distributing`
  (otherwise it would read a parked amount as a request and throw).
- `contracts/treasury.fc`, for the maximum stake: `stake_ceiling` with the third term;
  `set_loan_limits` (governor only) refuses any limit change from the close until the round starts, and its
  route; `set_min_loan` and `set_auction_floors_v2` dropped from the router; the getter's index 30 comment.
- `contracts/treasury.fc`, for the measured floor (Decisions 9 and 13): `request_loan_v2`'s `min_payment`;
  `loan_settlement`'s `floor_waived?`; `grossed_floor_rate` and `pool_floor_rate` removed; `distribute` and
  `settle_measured_rates`; the getter's index 34.
- `contracts/imports/constants.fc`, `contracts/schema.tlb`, `wrappers/Treasury.ts`, `docs/integration.md`:
  `op::set_loan_limits`; `set_min_loan` removed.
- `scripts/showState.ts`: the pool floor label; `scripts/setLoanLimits.ts` replaces `scripts/setMinLoan.ts`
  and `scripts/setAuctionFloors.ts` (deleted, the op is refused).
- `contracts/loan.fc`: Decision 11; the new code enters `loan_codes` through the upgrade's migrator
  `AddLoanCode202612`, which also refuses with `0xa106` when no participation has a `round_since` at or
  after now, and with `0xa108` when the newest `loan_codes` entry already is the new code (a second run).
  `RemoveLoanCode202612` (`wrappers/upgrade-code-test/remove_loan_code_2026_12.fc`) is the
  rollback's migrator.
- `scripts/sendMessageToLoan.ts`: says the governor (the multisig) sends it.
- `scripts/retryRecoverStakes.ts`: reads `get_retry_recover_stakes_fee`, prints the round's `size` and the
  fee, and attaches the fee plus 0.05 GRAM.
- `contracts/imports/constants.fc`: `op::settle_lost_loans`, `op::settle_parked_loans`,
  `op::retry_settle_parked`; `gas::recover_stake_result` re-measured for a park plus its share of the
  batch, so the request fee may rise.
- `contracts/schema.tlb`, `wrappers/Treasury.ts`: the new message and its sender.
- `scripts/retrySettleParked.ts`: halter or governor script for Decision 10.
- `scripts/settleLostLoans.ts`: a governor script that shows the round's `staked` and `recovering`
  loans and asks for the round to be typed back.
- `docs/architecture.md`: the recovery retry and give-up in the state machine section; the halter's
  list; the upgrade guard; the I-01 trade-off (a recorded deficit does not slow exits).
- `docs/integration.md`: the new op, `retry_burn_all` governor only.
- `graphs/21-retry-recover-stakes.dot`, `graphs/22-retry-burn-all.dot`, `graphs/27-upgrade-treasury.dot`:
  the new branch, the governor-only sender, the guard.
- `CHANGELOG.md`.

## Invariants

- **No double settlement.** A request is booked at most once: the put-back books nothing, and every
  settling path deletes the request from `recovering` or `staked` in the same transaction as it books.
  A put-back request can settle later only through a new `recover_stake_result` for it.
- **Exchange rate only rises.** The put-back does not touch `total_coins` or `total_tokens`.
- **The reward barrier.** A put-back round stays `recovering`, so it still owes its reward and holds
  later rounds' bills, as a round waiting for the elector does today.
- **Reserves.** A put-back keeps nothing and sends the whole incoming value back to the loan, and every
  `retry_recover_stakes` carries what its sends and the treasury's gas cost (Decision 1). A retry
  therefore never lowers the treasury's balance, however often it is sent, and a put-back loan's own
  balance never falls toward 0.
- **Instant rejection unchanged.** It carries at least the principal, so Decision 1 never applies.
- **Upgrade always possible.** A round that cannot leave `distributing` stops blocking upgrades at its
  `round_since`.
- **The fine charge only moves coins from the borrower to the pool and the burn.** With F = 0 every
  amount is today's. When the collateral covers `m + min_burn + seat fee + F`, the pool take, burn and
  seat fee equal the unfined amounts and the borrower's return is the unfined return less F. If config
  40 rose after the loan was decided, F can exceed that margin: the clamps then take the excess from
  the seat fee, then the burn, and the pool never gets less than the live code gives it. The borrower's
  return never goes below 0.
- **Only the elector moves the reference.** Y and each E come from elector values, which coins sent to
  a loan, before or after deployment, and values attached to manual pulls do not change.
- **Parked coins are reserved.** From park to settlement, `total_recovered` holds the principal and
  `total_borrowers_stake` the rest, so the collateral and reward are not lent, paid to unstakes or
  counted as surplus. Both return to the live code's values when the loan settles.
- **The deposit price is unchanged.** A loan's pending take leaves `pending_take` in the same
  transaction as its `new_coins` enter `total_coins`, as in the live code.
- **Each parked answer settles once.** A parked loan leaves `accrued` and `recovering` in the message
  that books it, and a second answer for a parked borrower books nothing.

## Compatibility

- **Storage (decided 2026-12-21):** the participation record gains a second optional tail after the
  pricing tail, `reference_yield:uint64` (nanoGRAM of elector reward per GRAM of stake). `pack_participation`
  always writes it; a record written before the upgrade has none and reads 0. Poker, gauge, the sdk and
  opentonapi parse the raw record and must accept the longer record before the upgrade (poker's
  `ParseParticipation` rejects extra tail bits); `get_participation` keeps its shape. The rollback strips it.
  `stake_held_until` of a `recovering` round gains the given-up value 1.
  Poker reads the field only in `held`. fleet-borrower and `TreasuryRoundStuck` (operation) keep treating
  the round as lent out and late, which it is.
- **Index 34 (decided 2026-12-21):** keeps its place and tuple length, and now returns the floor from the
  measured rates (see Decision 13), not the stored 24 bits. Readers that treated it as the governor's constant
  read the current floor; they must read it before each bid, since it moves when a round settles. The two
  measured rates (indices 35 and 36) must be non-zero at the upgrade, or the floor is 0 until a round
  settles; both migrators leave them as they are.
- **Messages:** one new governor op. `retry_burn_all` keeps its format, and a halter sender now gets
  `err::access_denied`. `retry_recover_stakes` keeps its format and must carry
  `get_retry_recover_stakes_fee(round_since)`, a new getter. `recover_stake_result` and every existing
  getter keep their formats.
- **Upgrade:** a code upgrade with a new migrator, `AddLoanCode202612`
  (`wrappers/upgrade-code-test/add_loan_code_2026_12.fc`). Like `GuardNotDistributing` it refuses while
  any round is `distributing` (exit 0xa101), since the new guard protects only the upgrades after this
  one, and it adds the new loan code to `loan_codes` under max(now, latest `round_since` + 1), so rounds
  after the upgrade use it. Unlike the new guard it also refuses for a wedged round. No other data
  migration.
- **Rollback (decided 2026-12-20, window corrected the same day):** the live code cannot read a new
  loan's answer (its `end_parse` fails on the trailing `elector_value`, exit 9, and the round's payout is
  stuck), and it does not see answers parked in `accrued`. Its `find_code` also keeps giving every round
  from the new key on the new loan code, so the extra `loan_codes` entry does harm and must go. A rollback
  to the live code therefore carries the migrator `RemoveLoanCode202612`
  (`wrappers/upgrade-code-test/remove_loan_code_2026_12.fc`). It removes the newest `loan_codes` entry,
  only when that entry is the new loan code, and refuses with:
  - `0xa101` while any round is `distributing`;
  - `0xa102` while a round keyed at or after the new code's first round is past bidding or has a standing
    bid (its borrowers signed their stake messages for a new-code address; after a rollback the elector
    would reject those stakes, and the live code charges an instant rejection the pool floor, the burn
    floor and the seat fee);
  - `0xa103` while a recovering round has a parked answer;
  - `0xa104` while a recovering round has a loan in `staked` (a put-back loan, which the live code would
    book as a loss);
  - `0xa105` when the newest entry is not the new loan code (the rollback already ran);
  - `0xa107` while the round open for bids (config 34's `utime_until`) is at or after the new code's first
    round. A bid for that round may be in flight, signed for the new-code address, before any participation
    exists to show it (found in the upgrade re-check, 2026-12-20);
  - `0xa109` when a participation record has bits past its pricing tail that are not exactly the 64 bits of
    `reference_yield`.
  It also rewrites every participation record that carries the `reference_yield` tail without it (the
  live code's unpack ends right after the pricing tail), keeping the record's other bits and references.
  The window is therefore from the upgrade until the round that existed at the upgrade starts (about 18 hours
  at most), outside a batch and with no loan put back. The first decide after the upgrade is of that round,
  whose loans use the old code, so it does not end the window. After that, a fault
  is fixed by a new upgrade. The rollback is built from the `contracts/` of the commit that builds
  `bd1bec3c…`, with this migrator. A rollback build that reads both was rejected: more code to audit, for a
  short window. **The stored pool floor returns on a rollback (decided 2026-12-21):** the top 24 bits of
  `auction_floors` are kept, so `bd1bec3c` reads the 570,000 the multisig last set. The run-book says to
  check it against the yield then.
- **Upgrade rule (decided 2026-12-20):** `AddLoanCode202612` also refuses with `0xa106` unless some
  participation has a `round_since` after now (its key is then at least now + 2). A latest round that
  starts in the upgrade's own second is refused too, since config 34 may rotate in that second and open
  bidding for the round after it. Without a participation for the next round its key
  would be now and the next round would take the new code, so a bid for it signed before the upgrade,
  against the old address, would be rejected by the elector and charged the floor. The run-book upgrades
  only while the next round already has a participation.
  It also refuses with `0xa108` when the newest `loan_codes` entry already is the new loan code. A second
  run would add the same code under a second key, and `RemoveLoanCode202612` removes only the newest one,
  so a rollback would leave the new code in force for the rounds after the first key.
- **Disclosure:** the plan was to push the source after the mainnet upgrade, as with the deposit pricing fix
  of 2026-11-28. The owner chose on 2026-12-22 to push before it: gap 1 needs an elector answer with no
  credit, and gap 2 needs the halter.
- **Readers:** poker README and the run-book page `TreasuryRoundBurnWaiting` name the halter for
  `retry_burn_all` and need a line each. A round that was put back stays `recovering` past
  `stake_held_until`, so the existing `TreasuryRoundStuck` alert fires for it after two hours, and its
  run-book page needs a step: `retry_recover_stakes`, then `settle_lost_loans` if the stake is gone,
  and never a pull by hand with `send_message_to_loan` while the round is being retried. A pull that
  reaches the loan before a put-back's `top_up` settles without it, and the `top_up` (about 1 GRAM of the
  borrower's) then stays in the loan and reaches the treasury unattributed. The page also needs the line
  "only the governor can pull by hand": the halter is refused with `err::access_denied`. And a time
  limit: retry the round or give it up within about 60 days. A put-back loan that nobody retries pays
  storage from its own balance, about 0.015 GRAM a day from about 1.1 GRAM, and freezes after about
  80 days. Its next `proxy_recover_stake` then bounces and the round's batch waits until the loan is
  unfrozen from an outside wallet and the governor pulls it. Each paid retry adds roughly 0.08 to
  0.15 GRAM, which is 5 to 10 more days.
- **Maximum stake, readers:** every reader that computes the ceiling from the minimum loan must take
  index 30 into account before the governor sets a value: fleet-borrower (`StakeCeiling`, seat.go), the
  public borrower (`limits.go`; and `floors.go`, which still reads index 30 as the old
  `stake_cap_floor` and would raise a borrower's own cap to it), gauge, the sdk, poker if it shows the
  ceiling, and the website (the auctions page and the playbook's fit calculator). A reader that is not
  updated keeps the formula, so it may build a bid over the stored limit, which `request_loan` refuses.
  Order: readers first, then the multisig sets the value. Outside operators of the public
  borrower cannot be made to update; until they do, a bid of theirs over the stored maximum is refused
  (no loan of the last six rounds staked more than 2,210,000). The run-book and poker README
  name `set_min_loan` where they mention the halter's minimum loan and need a line each.
- **Fines, loan code:** a new entry in `loan_codes` from the first round after the upgrade, added by the
  migrator. `recover_stake_result` gains a trailing `elector_value:Coins` from loans of the new code;
  update `contracts/schema.tlb` and `docs/integration.md`, and tell the explorer actions parser
  (opentonapi) if it reads the message strictly.
- **Fines, readers:** `accrued` gains entries while a round is `recovering`. fleet-borrower, gauge and
  the sdk read it as a raw reference only; `get_loan_request` is fixed in the same change.
  `total_borrowers_stake` rises while a round is parked, which gauge exports; check that no alert
  watches it before the upgrade. Borrowers see `loan_result` and `log_repayment` at the batch, minutes
  after their own answer. The governor's `take_profit` per loan is replaced by one per batch message,
  carrying the governance fees and, with no seat fee recipient set, the seat fees; the leftover of `recover_stake_fee` stays as surplus.
- **Fines, run-book:** `TreasuryRoundStuck` gets a step for a round that is `recovering` with `staked`
  empty and `accrued` non-empty: `retry_settle_parked`.
- **Cost of a retry:** the sender of `retry_recover_stakes` pays it, at least
  `get_retry_recover_stakes_fee(round_since)` (about 0.3 GRAM per loan in `size` plus `max_gas_fee` at
  today's prices), or the treasury refuses with exit 101. Each put-back costs the borrower only the
  forward fee and the loan's gas of its `top_up`, and the borrower gets back what each retry's fee left
  unspent. The changelog and `docs/architecture.md` say so.

## Acceptance criteria

- [x] A no-credit answer (`ok?` false, 1 GRAM) for a loan in `recovering` puts it back in `staked`: the
      round stays `recovering` and is stored, `deficit`, `total_coins`, `pending_take`,
      `total_request_fees` and `size` are unchanged, no `loan_result`, burn, seat fee or `take_profit` is
      sent, and the whole incoming value less only the `top_up`'s forward fee goes back to the loan; a
      small answer goes back whole as well (`tests/RecoveryRetry.spec.ts`).
- [x] After a put-back, a paid `retry_recover_stakes` sends `recover_stake` again, and an `ok?` true answer
      with the stake and a reward settles the loan as a first-time recovery does: the same `total_coins`,
      burn and seat fee, and a `loan_result` higher by what the retry's fee left unspent (above 0, below
      one `recover_stake_fee`); across the put-back and the retry the treasury keeps at least what a
      first-time recovery keeps (`tests/RecoveryRetry.spec.ts`).
- [x] `retry_recover_stakes` carrying one nanoGRAM less than `get_retry_recover_stakes_fee` is refused with
      exit 101 for the halter and the governor, sends nothing and changes nothing; carrying exactly the
      getter's value it resends every loan in `staked` (`tests/RecoveryRetry.spec.ts`).
- [x] Over 40 paid retries of a two-loan round with no credit, with the loan code stored whole, the
      treasury's balance after each retry is never lower than before it, and a loan's balance never falls
      (`tests/RecoveryRetry.spec.ts`).
- [x] With the loan code stored whole, a round put back 8 times and then left for 30 days keeps its loans'
      accounts active, every retry is answered, and once credit arrives every loan settles once with no
      deficit (`tests/RecoveryRetry.spec.ts`).
- [x] `RemoveLoanCode202612` after `AddLoanCode202612` restores the storage bit for bit, lands on
      `bd1bec3c…` and gives a later round the live loan address; a second run is refused with `0xa105`; it
      accepts a new-code round that is open with no bid, and refuses a new-code round with a standing bid
      or past bidding (`0xa102`), a recovering round with a parked answer (`0xa103`) or a put-back loan
      (`0xa104`), and a `distributing` round (`0xa101`), each leaving the storage and code unchanged; it
      compiles to method ids 0 and 0x6d67 with no COMMIT or SETCODE (`tests/TreasuryMigration.spec.ts`).
- [x] `AddLoanCode202612` is refused with `0xa106` when no participation has a `round_since` after now,
      and when the latest `round_since` equals now (`tests/TreasuryMigration.spec.ts`).
- [x] `RemoveLoanCode202612` is refused with `0xa107` once config 34 rotates to open bidding for a round of
      the new code, with no participation for it, leaving code and storage unchanged; it is accepted in the
      last second before the rotation (`tests/TreasuryMigration.spec.ts`).
- [x] A halter `send_message_to_loan` is refused with `err::access_denied` and sends nothing in a held round,
      in a recovering round (`tests/RecoveryRetry.spec.ts`) and for a round with no participation
      (`tests/Governance.spec.ts`, `tests/Access.spec.ts`); in held and recovering it changes neither the
      participation nor the loan's balance. The governor's pull reaches the loan in held, where the answer
      settles at once, and in recovering, where it is put back (`tests/RecoveryRetry.spec.ts`).
- [x] A second run of `AddLoanCode202612`, a round after the first, is refused with `0xa108`, leaving code
      and storage unchanged (`tests/TreasuryMigration.spec.ts`).
- [x] Two no-credit answers for the same loan, in either order with a successful one, never book the
      loan twice and never book it as a loss. The no-credit answer tested is a retry's (the second
      recovery attempt), with the value the loan really holds then, and it completes without running
      out of gas (`tests/RecoveryRetry.spec.ts`).
- [x] An instant rejection (`new_stake_error` with the whole stake) settles as before: the reward
      branch, collateral returned less the floor and fees (`tests/RecoveryRetry.spec.ts` and the
      existing tests of that case).
- [x] `settle_lost_loans`: refused for the halter and for anyone but the governor, refused for a round
      not `recovering`; for the governor it sets `stake_held_until` to 1 and sends `recover_stake` to
      every loan in `staked`, and the stored round keeps the 1; a no-credit answer afterwards settles as
      a loss exactly as the live code does (same `deficit`, `log::deficit`, round deleted once empty)
      (`tests/RecoveryRetry.spec.ts`).
- [x] `settleLostLoans.ts` refuses, without sending, while any loan of the round has pending credit in
      the elector or the round's election is still among the elector's past elections (run against a
      sandbox elector, or read the script).
- [x] `vset_changed` with config 15's `stake_held_for` raised after `distribute` stores the larger value
      and computes `stake_held_until` from it, and with it lowered keeps the stored one
      (`tests/RecoveryRetry.spec.ts`).
- [x] `retry_burn_all` from the halter is refused with `err::access_denied`; from the governor it works
      as before (`tests/Governance.spec.ts`).
- [x] `upgrade_code` is refused while a round is `distributing` before its `round_since`, accepted once
      that time has passed with the round still `distributing`, and accepted with no round
      `distributing` (`tests/TreasuryMigration.spec.ts`).
- [x] A round of three elected loans, one fined by 101 GRAM: the fined loan's pool take and burn equal
      the unfined amounts at the round's yield (to 1 GRAM), its `loan_result` is lower by the fine plus
      at most 1 GRAM, and the two unfined loans settle exactly as the live code settles them
      (`tests/FineCharge.spec.ts`).
- [x] Unfined loans whose yields differ by up to 0.4 GRAM per 1M, and loans of 850k and 3.15M stake
      in one round, are not charged (`tests/FineCharge.spec.ts`).
- [x] 10,000 GRAM sent by anyone to one loan's address before it is deployed, after it stakes, and
      after its `proxy_recover_stake`, and 5 GRAM attached to a `send_message_to_loan` pull of it, change
      no other loan's charge and do not make an unelected loan elected, and the sending loan's pool take rises as the live code's would
      (`tests/FineCharge.spec.ts`).
- [x] A round whose loans use the old loan code settles every loan with F = 0, through the batch
      (`tests/FineCharge.spec.ts`).
- [x] The new loan code stakes the treasury message's value less gas (not a balance it held before),
      sends `recover_stake` with `send::remaining_value` and the incoming value as the query id, still
      recovers after 100 put-back cycles with no balance of its own left, reports the
      answer's value less the query id (0 for an error, a bounce or a `new_stake` answer) in
      `elector_value`, and still relays its whole balance (`tests/Loan.spec.ts`).
- [x] An unelected loan (about 0.725 GRAM back), a negative reward and a given-up no-credit loss settle
      in the batch exactly as the live code settles them, with no charge (`tests/FineCharge.spec.ts`).
- [x] A round with one loan, and a round whose loans are all fined alike, settle as the live code does
      (`tests/FineCharge.spec.ts`).
- [x] While answers are parked, `available_now` rises by each parked loan's principal (as the live
      code's does), `get_surplus` rises by at most the request fee less gas, the deposit rate
      (`total_coins + pool_pending_take`) is the same as before the first answer, and
      `get_loan_request` does not throw; after the batch `available_now`, the deposit rate and
      `get_loan_request` equal the live code's values after the same answers, and `get_surplus` is
      higher than the live code's by exactly the leftovers the live code would have swept to the
      governor (`tests/FineCharge.spec.ts`).
- [x] A second answer for a parked borrower, ok or no-credit, books nothing, keeps its coins and does
      not move the request to `staked` (`tests/FineCharge.spec.ts`).
- [x] With config 20 or 21 changed between park and batch, `total_recovered` and
      `total_borrowers_stake` return exactly to the live code's values (`tests/FineCharge.spec.ts`).
- [x] `retry_settle_parked` sent while a chain runs, and again after the batch, settles each loan once,
      runs `settle_measured_rates` once and sends one `burn_all`; a restart after a stopped chain
      charges the same F as an unbroken batch (`tests/FineCharge.spec.ts`).
- [x] An answer that arrives while the round is `held` settles at once with no charge
      (`tests/FineCharge.spec.ts`).
- [x] A put-back loan holds the batch; after it is retried and answers, the batch runs and every loan
      settles once (`tests/RecoveryRetry.spec.ts`).
- [x] A batch of 100 loans finishes through the `settle_parked_loans` chain, no
      message above `gas_limit` or 255 actions; a stopped chain restarts with `retry_settle_parked`, which the halter
      and governor may send and anyone else may not (`tests/MaxGas.spec.ts`, `tests/FineCharge.spec.ts`).
- [x] An instant rejection while the round is `staked` settles at once, as today
      (`tests/FineCharge.spec.ts`).
- [x] With `max_stake_limit` 0, every bid, decide and getter value is the live code's
      (`tests/LoanSizeLimits.spec.ts`).
- [x] With `max_stake_limit` 3,000,000: a bid whose loan and collateral exceed it is refused, decide's
      top-up never takes a stake over it, the getter's index 30 returns 3,000,000; the factor term still wins
      when it is lower (`tests/LoanSizeLimits.spec.ts`).
- [x] `set_loan_limits` from the governor sets both limits to any values that pass
      the checks; a maximum below `min_loan × 1.1`, a minimum of 0, and a ceiling under
      `config_min_stake + fee::new_stake_confirmation` are refused; anyone else, the halter included, is
      refused with `err::access_denied`; `set_min_loan` and `set_auction_floors_v2` are refused with
      `err::invalid_op` (exit 107) (`tests/MinLoanHalter.spec.ts`, `tests/Governance.spec.ts`).
- [x] Any change of either limit from the close until the round starts is refused; before the close a
      change is accepted; with bids standing and limits of 7,000,000 and 8,000,000, one governor
      `set_loan_limits(700000, 3000000)` is accepted; a bid standing above a lowered limit is lent at its own
      size with no top-up (`tests/SoftClose.spec.ts`,
      `tests/LoanSizeLimits.spec.ts`).
- [x] `npm run check` passes (type-check, lint, all tests, `MaxGas.spec.ts` and `MinGas.spec.ts` green);
      any fee constant that moved is listed in the changelog.
- [x] The comments of Decisions 6 and 7 are in place (read the diff).

- [ ] `reference_yield` in the raw participation record equals the best elector reward per GRAM of stake
      among the parked elected loans once the answers park, and a given-up loss or a loan of the older code
      does not change it (`tests/FineCharge.spec.ts`).
- [ ] A restart (`retry_settle_parked`) after a stopped chain charges the same fines as an unbroken batch
      (`tests/FineCharge.spec.ts`).
- [ ] A batch of more than 49 loans spans several messages and every loan settles once
      (`tests/FineCharge.spec.ts`).
- [ ] The rollback migrator strips the `reference_yield` tail from a record the new code wrote, the live code
      `bd1bec3c` then processes that round, and the storage-restored-exactly test still passes
      (`tests/TreasuryMigration.spec.ts`).

- [ ] A bid's `min_payment` equals `muldivc(floor_rate, loan_amount, 1e9)` with `floor_rate` index 34, so
      `ceil(index 34 × loan / 1e9)` equals the stored `min_payment` for every loan size, and the collateral
      check uses it (`tests/AuctionFloors.spec.ts`, `tests/FineCharge.spec.ts`).
- [ ] Index 34 returns `ceil(max(last, previous) × (65535 − reward_share) / 65535)`, and the tuple length is
      unchanged (`tests/Getters.spec.ts`).
- [ ] A fully charged elected loan whose share is below `min_payment` pays `max(share, ceil(0.9 ×
      min_payment))` and is measured (`tests/FineCharge.spec.ts`).
- [ ] Only a waived answer is measured: an unelected loan with a top-up, an instant rejection, an unelected
      loan with a gift just past `min_payment`, a gap above one fine and a loan of the older code leave the
      rates unchanged (`tests/FineCharge.spec.ts`).
- [ ] A settlement writes at least `ceil(0.9 × max(last, previous))` and at most `ceil(1.25 × ...)`
      (`tests/FineCharge.spec.ts`).
- [ ] An elected loan whose gap passes one fine (half its stake unelected, or several fines) pays
      `max(min_payment, share of the charged reward)` and is not measured when that take is the floor
      (`tests/FineCharge.spec.ts`).
- [ ] A governor pull in `held` settles with today's formula, the floor applying
      (`tests/FineCharge.spec.ts`).
- [ ] An unelected loan and an instant rejection pay `min_payment`, capped at the collateral
      (`tests/FineCharge.spec.ts`).
- [ ] A loan of the older code settles exactly as the live code: the same `new_coins`, `loan_result` and
      burn (`tests/TreasuryMigration.spec.ts`).
- [ ] A round whose elected loans earn below the old floor lowers `last_measured_rate`
      (`tests/FineCharge.spec.ts`).
- [ ] With an empty history the floor and the pricing rate are 0, and a bid, decide and a settlement do not
      throw (`tests/AuctionFloors.spec.ts`).
- [ ] `set_loan_limits` refuses the halter; `set_auction_floors_v2` is refused; the top 24 bits of
      `auction_floors` survive `set_loan_limits`, and a rollback to `bd1bec3c` reads the old floor
      (`tests/MinLoanHalter.spec.ts`, `tests/TreasuryMigration.spec.ts`).
- [ ] `last_measured_rate` and `previous_measured_rate` are untouched by both migrators
      (`tests/TreasuryMigration.spec.ts`), and the upgrade run-book checks indices 35 and 36 are non-zero
      before the upgrade; its rollback section notes that `bd1bec3c` goes back to the stored 570 floor, to be
      checked against the yield then.
- [ ] `MaxGas.spec.ts` and `MinGas.spec.ts` stay green.

## Out of scope

- Binding `vset_changed` to the round's own election (H-03's second suggestion). The put-back makes an
  early recovery harmless for a fully elected loan, whatever moved the round on. A partly elected loan
  stays exposed, an accepted residual: see Open questions.
- A loan stuck in `recovering` with no answer coming back (a bounced `proxy_recover_stake`, which the
  treasury's `on_bounce` accepts silently, or an answer whose compute phase fails). Under parking it holds
  the whole round's batch, which the owner accepted on 2026-12-19, and only the governor's
  `send_message_to_loan` reaches it. One way to get there was real: a put-back loan whose balance reached
  0 froze from unpaid storage and bounced the next `proxy_recover_stake`. Decision 1's sender-paid retry
  closes it, since a put-back now sends the whole answer back and the loan's balance grows with each
  retry. A halter could also have emptied a put-back loan with cheap `send_message_to_loan` pulls (about 40
  pulls of 0.12 GRAM, each costing the loan about 0.046 GRAM), in a held round as well as a recovering one,
  so only the governor may pull, in every state; the halter gets `err::access_denied`. What is left needs an elector code change
  or a compute failure in the treasury.
- While a round waits, its lost loans' pending take stays in the deposit price, so deposits in that
  window pay for a take that may not arrive. Every open round already works this way. The window has no
  limit now, which `settle_lost_loans` ends.
- Counting bills in the treasury or a collection guard (Decision 4).
- Exit pricing or a pause while `deficit > 0` (I-01): documented as a trade-off only.
- The wallet guard for a missing `staking` key (I-06): it goes into the planned wallet release.
- A new metric or alert for a put-back round: `TreasuryRoundStuck` already covers it.
- Two or more fines on one loan in one round: the charge covers one, the rest is shared as today.
- An upgrade while a `settle_parked_loans` chain runs: Decision 5 guards only `distributing`. The
  chain's state is in the round and its messages, so `retry_settle_parked` resumes it after the upgrade.
- Raising the pool floor: declined on 2026-12-19.
- The final batch message's gas: the worst case measured 913,401 to about 934,000 of the 1,000,000 limit (8 `burn_all`, fines, deficits, a seat fee recipient). Re-measure if the batch path or `burn_ready_participations` grows.
- A lost loan's recorded deficit is higher than the real loss by about `recover_stake_fee` (about 0.3 GRAM), because the batch keeps that fee as surplus while the shortfall still counts it. Surplus minus deficit stays exact. A governor who tops up the recorded deficit puts in that much extra, and it shows as surplus.

## Open questions

None. Decided on 2026-12-19:

- The maximum stake limits the whole stake (loan, top-up and collateral).
- The governor sets both limits to any range (Decision 12); the halter's access was withdrawn on 2026-12-21.
- The first range is 700,000 to 3,000,000 GRAM, reviewed weekly.
- Accepted residuals of a partly elected loan, now only possible when a validator under the maximum
  stake divided by 4.5 is elected: recovered too early, it is booked as a loss and repaired by hand
  (the governor pulls the stake, refunds the borrower and clears `deficit`); recovered on time, it pays
  the fine charge for the unused part, at most one fine. Storing a recovered amount per loan (a layout
  change) and binding `vset_changed` to the round's election were declined.
- A loan waiting on the elector holds the round's payouts until it answers or the governor gives it up
  with `settle_lost_loans`; there is no automatic time limit.
- Accepted on 2026-12-22: a fined monopoly of Hipo's elected seats can lower the measured rate 10% a
  settlement (Decision 9, *Accepted residual*). An alert on the measured rate and a governor reset with
  `set_deposit_pricing` are the response.
