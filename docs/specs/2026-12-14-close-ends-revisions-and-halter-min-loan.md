# The close ends every request, and the halter may raise the minimum loan

**Status:** implemented (2026-12-14)

Amends the December 2026 bundle (built, committed, not deployed) before its single upgrade. It removes
the shrink revisions of `2026-11-17-soft-close-four-hours.md` and the shrink checks of
`2026-12-12-loan-size-limits.md` (Decision 1), and gives the halter a raise-only right on the minimum
loan, after the precedent of `set_assumed_fine` in `2026-12-12-leftover-top-up-share-only.md`
(Decision 4). Owner's decisions of 2026-12-14; the rest is marked as the spec's own.

## Problem

**Idle room after the close.** From the close until `participate_since`, `request_loan_v2` takes one
kind of request: a shrink of a standing request (the `shrink?` path in `contracts/treasury.fc`). A
rival can use it. Before the close it places requests that outrank the others and fill the pool, so
the others cannot fit and sit the round out. After the close it shrinks. Nobody can bid for the room
the shrink frees, because new bids stop at the close, so that room idles, and the rival pays the pool
floor and its seat fee only on what it kept. The soft close spec accepted a milder form of this (its
open question 2, the "size bluff") because a shrink was then the only way to still lend a loan that
late unstakes had made too large. The bundle's tail fill now does that at decide with no message: the
first bid that no longer fits is lent what is left, if that is at least the minimum loan. The shrink
has no job left, and it is the tool of the idle-room play.

**The minimum loan must follow the elector more often than a multisig order allows.** For election
1797213960 the electable line (the lowest stake a newcomer could be elected with, from an elector
simulation that uses each validator's own max factor; 372 validators, 14 of them signing max factor
3) was 675,000 GRAM. The smallest elected stake was 839,046 and the minimum loan is 680,000. A tail
fill below the electable line is staked but not elected, and costs an honest borrower about 425 GRAM
(its pool floor and seat fee, for nothing). Only the governor can move the minimum today
(`set_auction_floors_v2`), and a multisig order waits for several signers.

## In plain terms

**The close becomes final.** Today a loan auction closes four hours before the election's deadline,
or later if bids keep coming in its last 15 minutes. After the close nobody new may bid, but a
borrower who already bid may still make its loan smaller. That lets a bidder take all the room before
the close, so nobody else can fit, then shrink once nobody can answer. The freed room sits unused for
the round, and the bidder pays only on what it kept. From this change, nothing is accepted after the
close: no new bid, no change to a standing one. Before the close a bid may still be changed in any
direction, and a bid in the last 15 minutes still moves the close. One exception: the close never
moves past the deadline, so in the deadline's last 15 minutes a borrower may no longer make its loan
smaller or its price lower, because nobody would have time to answer.

Shrinking existed for one honest case: people withdraw after the close, the pool gets smaller, and a
loan no longer fits. The treasury now handles that by itself when it hands out loans: the first loan
that doesn't fit gets what is left, if that is at least the minimum loan.

**The halter may raise the minimum loan.** The halter is the emergency key that can already stop
the treasury. It gets one more right: to raise the minimum loan, never to lower it. The minimum has to
stay above the smallest stake the network would elect, and that line moves from election to election.
A multisig order is too slow for that. The halter may raise it only while bids are open, never from
the close until the next round starts. The governor can still set any value, and may lower it at any
time.

**What changes:**
- For **borrowers**: a request sent after the close is refused and its coins bounce back, as a new
  bid is today. Software that shrinks after the close must stop doing so. A raise of the minimum
  refuses bids below the new minimum; a bid already standing stays.
- For **stakers**: the idle-room play is gone. The pool still lends a loan that late withdrawals
  made too large, through the tail fill.
- For **integrators**: one new message for the halter and the governor. No getter changes shape.

**The main risk** is a bug that refuses a request that should land before the close, or lets one in
after it. The first costs a borrower one round's validation; the second is no worse than today. A
stolen halter key could set the minimum so high that every bid is refused, which the same key can
already do by stopping the treasury.

No decisions left: the owner settled the open questions and accepted one audit residual on 2026-12-14 (see Open questions).

## Definitions

**Concepts**

- *Close*: the later of the base close (four hours before `participate_since`) and the stored close
  that late bids extend, which an open participation keeps in its `stake_held_until` slot (soft close
  spec). `close` in `request_loan_v2`, the second value of `get_auction_close`.
- *Revision*: a `request_loan_v2` from a borrower that already has a standing request in the round.
  It replaces that request.
- *Shrink*: the soft close's revision after the close, under its shrink rule (the `shrink?` flag).
  Removed by this spec.
- *Last window*: the last 15 minutes before `participate_since`, where
  `now() + auction::extension > participate_since`. An extension there can no longer give the others a
  full 15 minutes to answer.
- *Empty auction*: a round with no participation yet. The soft close lets its first bid in after the
  base close; that bid opens a 15-minute window. Unchanged.
- *Minimum loan*: the least `loan_amount` a bid may ask for, in whole GRAM. `min_loan` in the code,
  stored in the `min_request_stake` bits of `auction_floors`; the getter and `set_auction_floors_v2`
  keep the name `min_request_stake` (`get_treasury_state` index 29).
- *Stake ceiling*: the most a borrower may stake, loan plus collateral: the minimum loan times config
  17's `max_stake_factor`, capped at config 17's `max_stake` (4.5 times the minimum on mainnet).
  `stake_ceiling()` and `stake_limit` in the code. It moves with the minimum loan.
- *Electable line*: the lowest stake a newcomer could be elected with, from an off-chain elector
  simulation. The contract cannot read it.
- *Tail fill*: the loan size limits spec's fill of the first bid that does not fit whole, with what is
  left of the round, when that is at least the minimum loan.
- *Fee-change window*: from the close or `participate_since`, whichever comes first (from
  `participate_since` in an empty auction), until the next round starts and its auction has no participation yet: `seat_fee_change_window?()`. The
  minimum seat rate and the pool floor rate change only inside it, and from this spec a raise of the
  minimum loan only outside it. On mainnet `participate_since` is 9,092 s before the round starts and
  the base close 14,400 s before that, so the window lasts about 6.5 h of each 18.2 h round (2.5 h
  when the close was pushed to `participate_since`); bids are open the other 11.7 h or more.
- *Halter*: the address set by `set_halter`. It may already stop the treasury (`set_stopped`), raise
  the assumed fine, set `rounds_imbalance` and send a few retry messages.

## Decision

### A. The close ends every request (owner)

1. In a round that has a participation, from the close until `participate_since`, every
   `request_loan_v2` is refused with exit 201 (`not_accepting_loan_requests`) and bounced, the same
   way a new bid after the close is refused today: a revision of a standing request, whatever it asks
   for, and a new bid.
2. Before the close nothing changes, except in the last window (item 3). A revision may move in any
   direction (loan, seat fee, cap), takes the current reward share, borrower fee rate and pool floor
   rate, and is checked against the minimum seat rate. A bid accepted in the last 15 minutes before the
   close, a revision included, moves the close as today.
3. In the last window, a revision is refused with exit 201 when it lowers `loan_amount`, or lowers the
   exact rate: refused when `seat_fee × old loan_amount < old seat_fee × loan_amount`, cross-multiplied
   exactly (both products under 2^240). New bids, and revisions that keep or raise both, still land
   and move the close up to `participate_since`. The cap (`max_stake`) is not restricted there: a lower
   cap moves leftover to the other winners and idles it only when every winner is at its limit, as the
   leftover spec accepts. The rule matters only when the close has been pushed into the last window;
   otherwise that window is already after the close. A borrower that raises its loan there keeps the
   rate by rounding the new seat fee up: `ceil(old seat_fee × loan_amount / old loan_amount)`; rounding
   down is a rate cut and is refused.
4. The empty auction keeps its rule: with no participation, the first bid is accepted until
   `participate_since` and opens a window.
5. The close check runs as soon as the participation is read, before the standing request is unpacked
   (spec's choice), so a refused request costs little gas. The body parse runs before it (the loads,
   `end_parse`, `check_new_stake_msg`, the address parse), so a malformed body still fails there with
   its own exit code; any well-formed request after the close gets 201. In a round past `open` the slot
   may hold the real `stake_held_until`, so the close check may not fire; the existing state check still
   refuses with 201, as today.

**Why the last window** (money audit, 2026-12-14). The close is capped at `participate_since`. After
about 17 extensions (about 13 GRAM of request fees) the close sits at `participate_since`, and a
revision one second before it is still before the close, with nobody able to answer. Two requests at
the ceiling could then shrink to the minimum loan and leave 2.7M to 4.7M idle. The remaining snipe
near `participate_since`, a new bid or a raise nobody can answer, is the residual the soft close spec
accepted.

Everything only the shrink needed goes (listed under Changes): the carry-over of the old request's
reward share, borrower fee rate and pool floor; the shrink cap rule for `max_stake`; the
loan-may-not-grow, exact-rate and cap-may-not-rise checks; the lower-address peer lookup and the
sort-key-may-not-rise check; the exemption from the max_validators eviction; the exemption from the
minimum seat rate; and the "a shrink never moves the close" branch. What stays for a revision: the old
collateral carried into the new request, the old entry removed from its bucket, and the same `size`.

**What an outside borrower sees.** After the close every well-formed request fails in the treasury's compute phase
with exit 201, before any state is written (no `commit()` on the path). Sent bounceable, as
`docs/integration.md` already requires, its value comes back less the gas and forward fees. Its
standing request, if any, is unchanged byte for byte. Sent non-bounceable, the value stays on the
treasury as surplus, as today.

**Gas.** An accepted request loses the bucket minimum lookup on every revision and a few branches.
A refused one throws early. The code review of 2026-12-14 measured two accepted paths over the old
`gas::request_loan` of 53,000, both with a full book of 100 whose lowest key is a tie, so the eviction
writes back a bucket in a wide sorted dictionary: a new request that takes the eviction at
`max_validators` 100 (up to 54,764 over 40 addresses), and a revision that takes the eviction after
config 16 lowers `max_validators` below the book size (65,834 in the tests, 67,609 the worst of 50
reviser addresses in the review's sweep). Both are likely in the live code too. **`gas::request_loan` rises from 53,000 to
70,000** (owner, 2026-12-14), so every accepted path is covered by its fee again. `request_loan_fee`
rises by 17,000 gas times the gas price, at most about 7 mGRAM (at 400 nanoGRAM per gas; about 1.1 mGRAM at the test config price). Borrowers read it live
before sending. Requests standing from before the upgrade paid the old fee; when they are released,
the counter `total_request_fees` drops by the new fee, clamped at 0, which under-reserves by at most
17,000 gas per such request (the same as the 48,000 to 50,000 raise of September 2026).

**What we give up.**
- A borrower whose validator fails after the close can no longer cut its loan, so it pays the pool
  floor and its seat fee on the full loan (and any fine on the full stake). Before, it could cut only
  down to the minimum loan.
- A borrower can no longer pick its own size after late unstakes. Decide picks it: the tail fill gives
  the first loan that does not fit exactly what is left, which is what a shrink to fit would have
  asked for. When the rest is under the minimum loan, both ways lend nothing, since a shrink also had
  to stay at or above the minimum.

### B. The halter may raise the minimum loan (owner; the design is the spec's)

**A new message, `set_min_loan`** (query_id uint64, min_loan uint32 in whole GRAM):

- The governor may store any value that passes the checks. The halter may store only a value strictly
  above the stored one. Anyone else, and the halter with a value not above, is refused with exit 103
  (`access_denied`) and nothing changes. This is `set_assumed_fine`'s rule.
- The checks of `set_auction_floors_v2` apply to both: refused with exit 109 when the value is 0, or
  when its stake ceiling, with the config 17 of that message, is below config 17's `min_stake` plus
  `fee::new_stake_confirmation` (1 GRAM).
- It writes only the minimum loan bits of `auction_floors`. The pool floor rate and the retired slot
  are kept. The excess goes back to the sender, as in the other setters.
- A raise, by anyone, is refused with exit 113 (`seat_fee_change_window`) while
  `seat_fee_change_window?()` is true: from the close until the next round starts. The same holds for
  `set_auction_floors_v2` when its minimum is above the stored one (today it may change at any time).
  A lowering (governor only) may land at any time.
- `set_auction_floors_v2` otherwise is unchanged: the governor only, all three values.
- No upper bound on a halter raise (open question 1).

**Why a new message and not the halter in `set_auction_floors_v2`.** That message carries the pool
floor rate and the retired slot too. A halter sender would have to echo the stored rate exactly, and
the contract would refuse it when the rate differs. A governor's rate change landing between the
halter's read and its send would then refuse the urgent raise. The halter's key would also sign a
message whose fields can move the rate, which the halter must never do, guarded only by an equality
check. A message with one field cannot touch the rate at all, and its test mirrors the assumed fine's.
The cost is a new op code, a router branch, a schema entry, a wrapper method and a script. The router
branch goes after `set_assumed_fine`, so no message routed before it pays for the extra comparison.

**Why no raise from the close** (money audit, 2026-12-14). A raise after the close changes who is
lent. With 715k left for the tail and a raise to 720k, a request at 60 per million is refunded and a
lower one at 51 per million with a 700k loan is lent whole in its seat. The rule also removes a raise
between two decide messages. A lowering after the close only lowers the tail fill's bar and the
ceiling, so a request that does not fit is filled rather than refunded, and top-up room can only
shrink, which the exact coverage check sizes. A lowering that lands between two decide messages can
fill a later request after an earlier one was refused under the old bar; the governor lowers inside
the window before decide, or after it.

**What the rule leaves: a raise while bids are open can still invert rank** (money audit finding 2,
accepted by the owner on 2026-12-14 as a stated residual). With the minimum raised from 700k to 720k
while bids are open, a request standing at 700k and 51 per million stays valid. If the remainder for a
higher request (1M at 60 per million) ends between 700k and 720k, for example after a small unstake
after the close, decide refuses that request's tail fill and lends the 700k request whole. The pool
loses about 9 to 20 GRAM and Hipo's seat fee about 7 GRAM; the higher bidder loses its round. It needs
a raise in that auction and a remainder inside the raise step. The policy keeps it rare: the halter
raises early in the auction and only by what is needed. Rejected fixes: a fill check on loan plus
collateral (barely helps, since collateral is small, and brings back small fills on large collateral)
and refunding later whole loans below the minimum after a refused fill (about 410 GRAM worse for
stakers in the same case).

**What a raise does while bids are open.** A new bid or a revision below the new minimum is refused
with exit 102 and bounced; a refused bid does not move the close. The ceiling rises, so new bids may
stake more and loans with `max_stake` 0 get top-up room up to it at decide. Standing requests are not
re-checked (owner): they stay and are lent whole at decide if they fit, and a refused revision leaves
the old request as it was. A capped loan keeps the cap it stored, raised to the ceiling of its bid.

**The governor lowers inside the window where it can.** A lowering while bids are open lowers the
ceiling: a bid in flight above it is refused with 109, and a standing request above it is lent whole
with no top-up, as the loan size limits spec accepts. After the close it reaches only decide.

**Bids in flight refused with 102: acceptable** (spec's view). The bounce returns the value less gas;
the request fee is not kept. The borrower can send again above the new minimum until the close. The
policy raises in steps of usually a few tens of thousands of GRAM, so only a bid within that step of the
minimum is touched, and live bids are 850k to 1.14M in small rounds. Two cases hurt more:
- a refusal that comes back too late to send again before the close;
- a borrower bidding at the old minimum during a bidding war, which can no longer answer with a
  higher rate alone, only with a larger loan.
Hence the timing guidance under C, and open question 2. The cost of the rule: a jump of the electable
line seen only after the close cannot be met in that round.

**The ceiling rises with the minimum.** Top-ups of uncapped loans and new stakes can then reach the
new ceiling. While the minimum stays at or under the smallest elected stake (the policy under C), the
ceiling stays at or under the elector's limit of 4.5 times that stake.

**A stolen halter key.** Today it can stop the treasury, which refuses every deposit and every bid,
and turn top-ups off. What a raise adds:
- A huge raise refuses every bid, the same as stopping. It cannot land from the close until the next
  round starts.
- It lifts the ceiling up to config 17's `max_stake`, so an uncapped loan's top-up (at most the loan
  itself) or one new bid can stake past the elector's limit. The excess earns nothing for a round,
  while the borrower still pays the pool floor on the whole loan.
The governor undoes it all with `set_halter` and `set_min_loan` or `set_auction_floors_v2`. Every
bound considered limits nothing that matters (open question 1).

**A governor floors order prepared before a halter raise** sets the minimum it carries when it lands,
which can undo the raise. Whoever proposes a `set_auction_floors_v2` order reads index 29 again before
the last signature.

### C. Operations, no code (owner)

- **The upgrade's floors order** sets the minimum loan to 700,000: `set_auction_floors_v2(585938,
  700000, 0)` in place of `(585938, 680000, 0)` in the second order of
  `scripts/upgrade_treasury.md`. 700,000 is the electable line of election 1797213960 (675,000) plus
  25,000, below the smallest elected stake (839,046). The stake ceiling becomes 3,150,000. It is a
  raise, so it must land while bids are open, not from a close until the next round starts, or it is
  refused with 113.
- **Policy.** When the electable line comes within 10,000 of the minimum loan, the halter raises the
  minimum to the line plus 25,000, never above the smallest elected stake. The governor lowers it when
  the line falls, inside the window where it can. A halter raise lands while bids are open, early in
  the auction, and avoids the last 30 minutes before the close (owner's decision on open question 2:
  a policy, not a contract rule); bids in flight below the new minimum get exit 102. From the close
  until the next round starts a raise is refused with 113, so the halter sends it once the round has
  started. While an election stalls (the next round does not start), the window stays open and no
  raise can land; the governor can still lower.
- **A floors order changes the rate or raises the minimum, never both.** A pool floor rate change
  lands only inside the window and a raise only outside it, so an order carrying both is always
  refused. `scripts/setAuctionFloors.ts` refuses to build one.
- **Cost of the margin** (spec's estimate, scaled from the loan size spec's figure of about 20 GRAM
  for 31k of excess). With a newcomer elected at the line, the elector's limit is 4.5 × 675,000 =
  3,037,500. A stake between that and the ceiling (3,150,000) has up to 112,500 of excess earning
  nothing for the round, about 73 GRAM of share. Live big-round bids are about 2.72M (loan size limits
  spec), under both. The remainder that can idle grows from 680,000 to 700,000.
- **The gauge alert** that proposes the number is a later spec.

## Changes

**`contracts/treasury.fc`, `request_loan_v2`** (around lines 1021 to 1290 in the tree today):
- Drop the locals `old_min_payment`, `old_borrower_reward_share`, `old_request_fee`, `old_max_stake`
  and `lower_peer?`. `old_loan_amount`, `old_seat_fee` and `old_sort_key` stay, to find the old bucket
  and for the last-window check; `old_stake_amount` stays for the collateral carry.
- Drop the lower-address peer lookup (`udict_get_min?` on the old bucket) and its comment.
- Move the close check up: right after `unpack_participation`, when `f?`, refuse with 201 when
  `now() >= max(participate_since - auction::base_close_before, auction_close)`. Rewrite the
  soft close comment block: the close ends every request; the empty auction's first bid opens a window.
- Drop `shrink?`, the `throw_if(..., new_request?)` and the share and fee carry-over.
- Check the minimum seat rate for every bid (drop `ifnot shrink?`).
- Compute `min_payment` from `pool_floor_rate(auction_floors)` always (drop the scaled old floor).
- Raise a non-zero `max_stake` to the ceiling always (drop `min(stake_limit, old_max_stake)`).
- Replace the shrink checks block with the last-window check: when `new_request?` is false and
  `now() + auction::extension > participate_since`, refuse with 201 when `loan_amount <
  old_loan_amount` or `seat_fee * old_loan_amount < old_seat_fee * loan_amount`.
- Drop the key-rise check after the sort key (`udict_get_next?` and `lower_peer?`).
- Move the close for every accepted bid in the zone (drop `ifnot shrink?`).
- Run the eviction whenever `size > max_validators` (drop `& (~ shrink?)` and its comment).
- Rewrite the comments that name shrinks: the rate cap ("for normal bids and shrinks alike"), the
  minimum seat rate, the pool floor, the loan size limits block.

**`contracts/treasury.fc`, elsewhere:**
- `seat_fee_change_window?()`: "no normal (non-shrink) bid can land" becomes "no request can land". For
  an open participation it also opens at `participate_since`: `now() >= min(close, participate_since)`.
  Otherwise a config 15 change that moves `participate_since` below a stored close would leave a gap
  where no request lands but a raise of the minimum does (code review, 2026-12-14).
- `get_auction_close`: comment only. Status 1 means new bids and revisions while
  `now < min(close, participate_since)`, nothing after.
- `set_min_loan`: the new handler (Decision B), refusing a raise with 113 while
  `seat_fee_change_window?()` is true.
- `set_auction_floors_v2`: refuse with 113 a minimum above the stored one while
  `seat_fee_change_window?()` is true; rewrite "The stake floors may change at any time"; name
  `set_min_loan` in the comment.
- `route_internal_message`: a branch for `op::set_min_loan` after `set_assumed_fine`.

**Other contract files:**
- `contracts/imports/constants.fc`: `op::set_min_loan` (a new code, never a retired one); the comment
  at `auction::extension` ("After the close only shrink revisions are taken").
- `contracts/imports/utils.fc`: the rate cap comment ("normal bids and shrinks alike").
- `contracts/schema.tlb`: the `request_loan_v2` comment (after the close nothing lands); a new
  `set_min_loan` entry; the `set_auction_floors_v2` comment (a raise only outside the window). In the
  retired `request_loan` entry (around line 288), drop "for a shrink after it".

**Wrappers and scripts:**
- `wrappers/Treasury.ts`: `sendSetMinLoan`; the op code; the `AuctionClose` doc comment (status 1);
  the `seatFee` comment around line 603 ("for a shrink after it").
- `scripts/setMinLoan.ts` (new): for the halter or the governor; shows the stored minimum and the
  ceiling before and after, refuses locally a halter value not above the stored one, and warns when a
  raise would meet the window (`get_auction_close`).
- `scripts/setAuctionFloors.ts`: the policy text (line plus 25,000, raise at 10,000, never above the
  smallest elected stake, the governor lowers); reading index 29 again before the last signature;
  refuse locally an order that both changes the pool floor rate and raises the minimum.
- `scripts/showState.ts`: the auction line ("closed to new bids, shrinks allowed until" becomes
  "closed: no request lands until"), the status 2 text, and the rate column comment around line 543
  ("a shrink").
- `scripts/setSeatRate.ts`: the comment on shrinks.
- `scripts/upgrade_treasury.md`, December 2026 bundle:
  - the second order with 700,000, sent while bids are open (a raise is refused with 113 in the
    window);
  - step 3 of "Before sending" against 700,000;
  - the borrower list: fleet-borrower and the public borrower drop after-close shrinks before the
    upgrade;
  - timing: an upgrade landing between a round's close and `participate_since` refuses revisions at
    once, so keep away from that window;
  - rollback: the live code refuses `set_min_loan` (exit 107) and takes shrinks again, and reads
    700,000 as the old least loan plus collateral.

**Documents and diagrams:**
- `docs/architecture.md`: the soft close part (from "From E until `participate_since`" to the end of
  the shrink list), the shrink sentence in *Loan size limits*, the shrink sentence under the seat fee,
  and the halter's rights.
- `docs/integration.md`: *Reading the Auction Close* (status 1 and the whole "After the close"
  part, with the last-window rule and the rounding-up of a raised loan's seat fee there); the pending
  bundle release note gets two items: nothing lands after the close and no shrink or rate cut in the
  last window, and the halter may raise index 29 while bids are open. The older release notes stay as the record.
- `graphs/04-request-loan.dot`: the label ends "after it nothing lands"; regenerate the SVG.
- `CHANGELOG.md`: the unreleased bundle entry.
- `docs/specs/2026-11-17-soft-close-four-hours.md` and `2026-12-12-loan-size-limits.md`: a one-line
  "amended by" note at the top.

**Tests** (rewritten from shrink to refused, or replaced):
- `tests/SoftClose.spec.ts`:
  - The accepted shrink, the two key-rise acceptances, the carried share and fee, and the
    max_validators case each become: the revision after the close is refused with 201, and the
    request, `total_borrowers_stake` and `total_request_fees` are unchanged.
  - The eight-case refusal table collapses into one test with a larger, an equal and a smaller loan.
  - The greedy test ("a shrink makes a skipped request fit") is replaced by the late-unstake tail fill
    test.
  - The three gas tests that measure shrinks measure instead a refused revision after the close and a
    revision before it in the full book and in the one-bucket book.
  - The chained-requests test keeps its refusal at `participate_since`, sent as a revision.
- `tests/SeatAuction.spec.ts`: the shrink refusal test becomes "every revision after the close is
  refused with 201", including the rate-cap case, which used to fail with 109. The "valid shrink after
  the rates were raised in the window" test keeps the window changes and the late new bidder, and its
  revision is refused.
- `tests/LoanSizeLimits.spec.ts`: "should hold a shrink after the close to the same checks" becomes a
  raise while bids are open (a revision below the new minimum is refused with 102, the old request
  stands). "should store T when a shrink adds a cap" becomes a revision after the close refused with 201.
- `tests/LoanSizeLimits.spec.ts` or a new `tests/MinLoanHalter.spec.ts`: the `set_min_loan` cases and
  the window rule. The `tests/SeatAuction.spec.ts` calls that set the minimum inside the window keep
  or lower it and still pass; rename "the stake floors at any time" (a raise only outside the window).
- `tests/DepositPricing.spec.ts`: add `set_min_loan` to the list of setters that keep every other
  `loan_config` field.

## Invariants

- **Nothing lands after the close.** In a round with a participation, no `request_loan_v2` is accepted
  at or after the close, and no revision in the last window lowers its loan or its exact rate. The soft close's `now() < participate_since` and `state == open` checks stay,
  so no request is accepted after the snapshot of available funds.
- **A refused request changes nothing.** It throws before any state is saved, so the participation,
  `total_borrowers_stake` and `total_request_fees` stay byte-identical, and the bounce returns the value.
- **The close only grows**, and never past the `participate_since` of the moment it is written.
  Unchanged; every accepted bid in the zone moves it.
- **Every request is priced at its bid.** Its pool floor rate, reward share and borrower fee rate are
  the ones in force when it was accepted, before the close. No later request changes them; a tail fill
  scales the pool floor and seat fee amounts with the loan, as in the loan size limits spec.
- **The minimum loan.** Only the governor lowers it. A halter message stores a strictly higher value or
  nothing. No raise lands from the close until the next round starts, so decide never runs with a
  minimum above the one bidders saw at the close. Every stored value is above 0, with a ceiling of at least config 17's `min_stake` plus 1 GRAM
  at the time it was stored. The pool floor rate and the retired slot are never written by
  `set_min_loan`.
- **Loans lent.** A whole loan is at least the minimum of its bid; a tail fill is at least the minimum
  at decide. The loan size limits invariants on the ceiling, coverage and idle capital hold unchanged:
  only a lowering can land between decide messages, and it can only shrink top-up room.

## Compatibility

- **Stored layout.** Unchanged. `set_min_loan` writes the existing 32 bits of `auction_floors`.
- **Messages.** `request_loan_v2` keeps its body; only when it is accepted changes. `set_min_loan` is
  new; the live code refuses it with exit 107.
- **Getters.** No shape changes. `get_auction_close` status 1 now means "nothing lands from the close".
  Readers that act on status 1 after the close (fleet-borrower's shrink, `scripts/showState.ts`) change
  their behaviour or wording.
- **Upgrade.** Same single upgrade and migrator as the bundle. A live open participation needs nothing.
  If the upgrade lands between the close and `participate_since`, revisions are refused from that
  moment, so time it outside that window, as the bundle section already asks.
- **Rollback to `7cc86109…`.** Nothing to migrate for this spec. The live code takes shrinks again and
  reads the stored minimum in its old meaning (least loan plus collateral).
- **Off chain, before or with the upgrade:**
  - fleet-borrower drops its after-close shrinks and its planned standby request (its own spec);
  - the public borrower drops any after-close shrink (its own spec);
  - any other borrower that shrinks after the close is refused with 201 and loses nothing but gas;
  - gauge, sdk, mcp, the website and the playbook page update text that says a borrower may shrink
    after the close;
  - the halter's operator gets `scripts/setMinLoan.ts` and the policy.

## Acceptance criteria

All in `tests/SoftClose.spec.ts` unless named.

**The close:**
- [x] After the close, a revision of a standing request is refused with exit 201 for a smaller, an
      equal and a larger loan. The value bounces, and the participation cell, the request (as
      `get_loan_request` returns it), `total_borrowers_stake` and `total_request_fees` are unchanged.
- [x] After the close, a new bid is refused with 201, as today.
- [x] After the close, a revision that also breaks the rate cap is refused with 201, not 109
      (`tests/SeatAuction.spec.ts`).
- [x] A revision in the last 15 minutes before the close is accepted and moves the stored close to
      15 minutes after it. A revision before the zone leaves it.
- [x] With the close pushed to `participate_since`, in the last window: a revision with a smaller loan
      is refused with 201; a revision with the same loan and a seat fee 1 nanoGRAM lower is refused
      with 201; both leave the request unchanged. A revision that raises the loan or the rate, one that
      keeps both, and a new bid are accepted, and the close stays at `participate_since`.
- [x] A shrink at one second before the close, outside the last window, is accepted and moves the
      close to 15 minutes after it.
- [x] Before the close, a revision may raise the loan, lower the exact rate, raise or drop the cap, and
      it stores the current pool floor rate, reward share and borrower fee rate.
- [x] After config 16 lowers max_validators below `size`, a new bid before the close evicts the lowest
      request, and a revision after the close is refused and evicts nobody.
- [x] Empty auction: the first bid after the base close is accepted and opens a 15-minute window, as
      today.
- [x] A late unstake between the close and `participate_since` shrinks the pool so the last loan no
      longer fits whole: decide lends it what is left as a tail fill (loan, pool floor and seat fee
      scaled as in the loan size limits spec), with no message from its borrower.
- [x] In a state past `open`, a request is refused with 201.

**The minimum loan:**
- [x] `set_min_loan` from the halter with a value above the stored one is accepted and stores it; the
      pool floor rate and the retired slot are unchanged (`tests/LoanSizeLimits.spec.ts` or
      `tests/MinLoanHalter.spec.ts`).
- [x] From the halter, an equal or lower value is refused with 103 and nothing changes; from anyone
      other than the halter and the governor, any value is refused with 103.
- [x] From the governor, a lower value is accepted; 0, and a value whose ceiling is under config 17's
      `min_stake` plus 1 GRAM, are refused with 109.
- [x] A raise is refused with 113, and nothing changes, at the close, between `participate_since` and
      decide, during decide and after it until the next round starts: from the halter and the governor
      by `set_min_loan`, and by `set_auction_floors_v2` with a higher minimum. Once the next round has
      started, before its close, the same raise is accepted.
- [x] A lowering from the governor (`set_min_loan` and `set_auction_floors_v2`) is accepted inside the
      window and outside it.
- [x] After a config 15 change moves `participate_since` below a stored close, between the two a request
      is refused with 201 and a raise of the minimum with 113.
- [x] The audit's case: 715k left for the tail, a raise to 720k after the close is refused with 113,
      and decide fills the request at 60 per million, not the one at 51 per million.
- [x] A raise while bids are open: a bid in flight below the new minimum is refused with 102 and
      bounced; a standing request below it stays and is lent whole at decide; its revision below the
      new minimum is refused with 102 and leaves it unchanged; a bid between the old and the new
      ceiling is accepted.
- [x] A raise while bids are open, then decide: an uncapped loan's top-up room uses the new ceiling.
- [x] `set_min_loan` keeps every other `loan_config` field (`tests/DepositPricing.spec.ts`).

**Gas, upgrade, release:**
- [x] `tests/MaxGas.spec.ts` and `tests/MinGas.spec.ts` are green, and the request gas tests show
      every accepted and refused path under `gas::request_loan` (70,000), including a new request
      and a revision that take the eviction in a full book whose lowest key is a tie.
- [x] The upgrade from the live code still passes (`tests/TreasuryMigration.spec.ts`, "should upgrade
      the live account with no migrator and land on the released code hash", and the dry-run tests).
      After it, at a time between the close and `participate_since`, a revision of a request placed
      under the live code before the upgrade is refused with 201, and the request is unchanged.
- [x] `npm run check` passes.

## Out of scope

- **A per-request minimum fill.** Declined: the electable line is below the minimum loan today, and the
  halter's right keeps it there.
- **fleet-borrower and the public borrower.** Separate specs. Their impact is listed under
  Compatibility.
- **The gauge alert** that proposes the minimum from the electable line. A later spec.
- **Refunding whole loans below a raised minimum at decide.** The owner chose no re-check at decide:
  a borrower picks its own loan, and a halter-only refund would be one more way to cancel bids.
- **The ranking rule, the extension length and the base close.** Unchanged.
- **A request whose signed stake the elector rejects** (a bad signature in `new_stake_msg`), another way
  to leave room idle. Not investigated; a follow-up.

## Open questions

None. Decided by the owner on 2026-12-14:

1. **An upper bound on a halter raise:** none beyond today's checks. A stolen halter key can already
   refuse every bid by stopping the treasury, and every bound the contract could check limits almost
   nothing (a cap where the ceiling reaches config 17's `max_stake` is about 2,222,223 GRAM; the
   smallest elected stake is in the elector's state, which a contract cannot read).
2. **Refusing raises in the last 30 minutes before the close:** not in the contract. The halter's
   policy avoids those minutes; a wider contract window would block a raise for a line that jumps late
   in the auction.
3. **Money audit finding 2** (rank inversion after a raise while bids are open): accepted as a stated
   residual, under Decision B.
