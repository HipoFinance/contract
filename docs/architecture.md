# Hipo Architecture

This document explains how the Hipo contracts work together and which invariants any change
must preserve. It complements the message-flow diagrams in `graphs/` (one per flow, start
with `00-legend.dot`) and the TL-B schemas in `contracts/schema.tlb` and
`docs/integration.md`.

Terminology: GRAM is the network coin (rebranded from TON), hGRAM is Hipo's jetton
(rebranded from hTON). The network itself is still called the TON blockchain.

## The big picture

Stakers deposit GRAM into the **treasury** and receive **hGRAM** jettons. The treasury lends
the pooled GRAM to **borrowers** (validator node operators) each validation round through
per-round **loan** contracts on the masterchain. Borrowers stake the loans in the Elector,
earn validation rewards, and the rewards are split between the borrower, the protocol
(governance fee), and the pool. Stakers' rewards are not paid out directly: they accrue in
the exchange rate, because rewards increase `total_coins` while `total_tokens` stays fixed.

The exchange rate is the core accounting identity:

- Minting a deposit: `tokens = coins * total_tokens / (total_coins + P_net)`, where `P_net` is the
  pending take of the rounds that still owe their reward (see *Deposit flow*). With no round owing,
  it is `coins * total_tokens / total_coins`.
- Burning on unstake: `coins = tokens * total_coins / total_tokens`

Tokens in flight are tracked separately: `total_unstaking` for pending withdrawals, which
only enter `total_coins`/`total_tokens` at the moment tokens are actually burned.
`total_staking` is a leftover of deferred deposits, which no longer exist, and is always 0.

**Dead shares** keep both totals permanently positive: the treasury starts with
`total_coins = total_tokens = 10 GRAM` of shares owned by no wallet (on mainnet they were
minted at the current rate by the dead-shares migration — see
`scripts/upgrade_treasury.md`). Because burns can only originate from wallet-held tokens,
the dead shares can never be burned, so no rate computation needs a zero-guard and there is
no "last staker" special case — rounding dust on the final unstake stays in the pool. The
backing 10 GRAM is aliased with the storage buffer (`fee::treasury_storage`): the
`available_ton` formulas subtract the buffer, which keeps the dead backing unlendable and
unpayable, while `calculate_min_coins` counts it through `total_coins` (not separately), so
the governor cannot withdraw it as surplus. Dead shares also close the first-depositor
inflation attack: donating via `gift_coins` accrues pro-rata to the dead shares, so
inflating the rate strictly loses money (see `docs/specs/2026-07-18-mint-dead-shares.md`).
The parent's jetton supply counts only wallet-held tokens and therefore stays below the
treasury's `total_tokens` by the dead amount.

## Contracts

| Contract | Chain | Instances | Role |
| --- | --- | --- | --- |
| `treasury.fc` | basechain | 1 | Pool accounting, loan lifecycle, round participation, governance |
| `parent.fc` | basechain | 1 (upgradable via `old_parents`) | Jetton master; proxies all wallet ↔ treasury traffic |
| `wallet.fc` | basechain | 1 per user | TEP-74-style jetton wallet with extra fields for staking/unstaking in progress |
| `loan.fc` | masterchain | 1 per borrower per round | Holds a loan; can only send stakes to the Elector, so borrowers cannot withdraw loans |
| `collection.fc` | basechain | 1 per round | NFT collection of that round's bills; fans out `burn_all` at round end |
| `bill.fc` | basechain | 1 per deferred operation | SBT (non-transferable NFT) recording a pending unstake: amount and owner (a bill still carries a direction flag, but deposits no longer mint bills) |
| `librarian.fc` | masterchain | 1 | Deploys and pays storage for shared library cells used by wallet/loan/bill code |

Code cells for loan, collection, and bill are versioned per round in the treasury
(`loan_codes`, `collection_codes`, `bill_codes` dictionaries keyed by `round_since`), so old
rounds keep resolving their historical addresses after a code upgrade.

## Validation rounds and the participation state machine

TON validation rounds are consecutive, but their lifecycles overlap: while round *N* is
validating, the election for round *N+1* runs, and round *N*'s stakes stay frozen in the
Elector for `stake_held_for` after round *N* ends. The treasury therefore keeps up to three
`participations` at once, keyed by `round_since` (the unix time the round's validator set
takes effect) — informally the "odd" and "even" chains of rounds.

Each participation moves through these states (`participation::*` in
`imports/constants.fc`):

1. **open (0)** — created by the first `request_loan_v2` for the upcoming round; borrowers'
   requests are collected and sorted. While a round is open, its `stake_held_until` slot holds the
   auction's stored close S instead (see *The auction has a soft close* below); `distribute`
   overwrites it with the real value.
2. **distributing (1)** — entered by `participate_in_election` once the election window
   opens. `distribute` snapshots the available balance *in the same transaction* and decides
   which loan requests to accept (`decide_loan_requests` / `process_loan_requests`).
3. **staked (2)** — accepted loans have been sent through loan contracts to the Elector.
4. **validating (3)** — `vset_changed` observed the round begin.
5. **held (4)** — the next `vset_changed`; the round is over but stakes are frozen.
6. **recovering (5)** — after `stake_held_until`, `finish_participation` triggers
   `recover_stakes`; each `recover_stake_result` books rewards or punishments.
7. **ready_to_burn (6)** — the last loan of this round is recovered and its rewards are in
   `total_coins`. The round holds its bills here for as long as any *older* round can still book
   rewards, so that its deferred unstakes are not paid at a rate which excludes them.
8. **burning (7)** — no older round owes rewards any more, so `burn_all` is sent to the
   round's collection. This is also where the published rate window is measured — see
   *The rate window* below. Every bill burns back into the treasury (`mint_tokens` /
   `burn_tokens`), and `last_bill_burned` deletes the participation.

`vset_changed` is driven by config parameter changes (elector validator-set updates), and
most stages have a governance-triggerable retry (`retry_recover_stakes`, `retry_burn_all`,
`retry_mint_bill`, `retry_burn_ready`) in case a message is lost. `retry_burn_all` also accepts a
round in `ready_to_burn`, which is the escape hatch when an older round is stuck and would
otherwise hold that round's bills forever.

### Loan economics

`distribute` limits how much can be lent in one round via `rounds_imbalance`, so one of the
two round chains cannot starve the other. Borrowers post their own stake alongside the loan
(`total_borrowers_stake`); on recovery, the reward is split by `borrower_reward_share` (out
of 65535), the treasury's share pays `governance_fee` (out of 65535) to the governor, and the
remainder increases `total_coins` for all hGRAM holders. Losses are deducted from the
borrower's own stake first — stakers are only exposed after the borrower's stake is
exhausted.

**The reward share is the protocol's, not the bid's.** `request_loan_v2` does not read it from the
message. It snapshots `reward_share` from the loan config, which the governor sets with
`set_reward_share`. The pool therefore receives at least
`reward × (65535 − reward_share) / 65535` from every loan, whatever anybody bids. See
`docs/specs/2026-09-19-protocol-set-reward-share.md`.

**The bid is a seat fee, and the pool has a floor.** Since the seat fee auction
(`docs/specs/2026-12-09-seat-fee-auction.md`) a borrower bids the seat fee `F` it offers Hipo for the
loan `L` it asks for, and `request_sort_key` ranks bids by `F / L`, highest first. The top 40 bits of the
key are `floor(F × 2^48 / L)`, the low 80 are the smaller-loan-wins tie-break as before. The reward
share no longer enters the key, because it is the same for every request. A bid whose rate is not below
1/256 per GRAM is refused with `err::invalid_parameters` (109), so the key cannot saturate.

What a borrower used to promise the pool is now one governor-set number, the pool floor rate
`r_pool` (nanoGRAM per GRAM lent, stored in the 24 bits that held `min_efficiency`). A request snapshots
it applied to its loan, `m = ceil(r_pool × L / 10^9)`, in its `min_payment` slot, and the pool's take is
still `max(m, contractual share)`. A top-up does not scale `m` (see *The top-up is share-only*); only a
tail fill does. A loan the elector
returns unelected pays the pool `m` out of collateral, so holding capacity that earns nothing costs the
holder. When borrowers compete, the extra money goes to Hipo through the seat fee and not to the pool.

**The top-up is share-only.** What a round has left after the accepted loans is spread across them in
proportion to `loan_amount` (`accrue_amount`, the top-up), but `m` and `F` stay as they were bid, on `L`
alone. A seat fee a borrower pays is therefore its bid rate times the loan it asked for, and the pool's
floor does not grow with the top-up. The top-up only earns the pool its usual share of the reward
(`reward × (65535 − b) / 65535`, which grows with the stake). So the collateral that covers the loan covers
any top-up, and a bid at the edge of the request check is no longer left without one. See
`docs/specs/2026-12-12-leftover-top-up-share-only.md`.

**The room a loan has for a top-up** is a constant per loan, worked out again in each decide message:

    X    = min(C, L + S + L)          C = min(max_stake if non-zero, T); the L term is A <= L
    room = max(0, X - L - S)

so a top-up never passes the stake ceiling `T` (below) or the borrower's own cap, and never exceeds the
loan itself. With config 40's proportional fine part `f_e = max(f, f_g)` above 0, the loan gets its whole
room or none: the whole only while its collateral covers `m + burn floor + F + fine(L + S + room)`. The
governor's assumed fine part `f_g` (`set_assumed_fine`, stored in `loan_config`, 0 by default) is a floor
under config 40's proportional part, used only to size top-ups. The halter may raise it but never lower
it, so a reaction to a config 40 proposal does not wait for a multisig. At 2^32 − 1 top-ups are off. It
never touches the bid check in `request_loan_v2`. With `f_e = 0` (mainnet today: a flat 101 GRAM) the
collateral sets no limit on a top-up. If config 40 rose after the bid and even `A = 0` no longer fits,
the loan gets no top-up. `recover_stake_result` still bounds what it collects at `reward + stake_amount`,
as a last guard.

**Loan size limits.** The governor sets one number, the minimum loan (`min_request_stake` in
`auction_floors`, whole GRAM). The stake ceiling follows from it and config 17 of the network:

    stake ceiling = min(floor(minimum loan × 10^9 × max_stake_factor / 65536), max_stake)      (config 17)

It is 4.5 times the minimum loan on mainnet, the elector's own rule (it elects at most 4.5 times the
smallest elected stake), so the minimum loan is kept close to the lowest stake a newcomer could be elected
with (the electable line). `request_loan_v2` refuses a bid when the loan is below the minimum loan (exit
102), when the loan plus collateral is above the stake ceiling (exit 109), or when the max_factor signed
in its stake message is below config 17's (exit 109). A non-zero `max_stake` below the stake ceiling is
raised to it and the request stores the raised value; 0 still means no cap of the borrower's own. A
revision is a new bid under the same checks, and nothing lands after the close. The slot that held
`stake_cap_floor` is retired: always 0, never read, and the setter refuses anything else.
`set_auction_floors_v2` and `set_min_loan` also refuse a minimum loan of 0 and one whose stake ceiling is
under config 17's `min_stake` plus 1 GRAM. The governor may set any value. The halter may only raise the
minimum loan, with `set_min_loan`, and a raise by anyone lands only while bids are open: from the close
until the next round starts the treasury refuses it with exit 113. So decide never runs under a minimum
higher than the one bidders saw at the close. A raise refuses later bids below the new minimum; requests
already standing stay. See `docs/specs/2026-12-12-loan-size-limits.md` and
`docs/specs/2026-12-14-close-ends-revisions-and-halter-min-loan.md`.

**The tail fill.** In `decide_loan_requests`, a bid with `L ≤ available` is lent whole, in rank order. The
first bid that does not fit is lent what is left, `L′ = available`, when `L′ ≥ L_min` and
`L′ + S ≥ min_stake + fee::new_stake_confirmation`; its `m` becomes `ceil(m × L′ / L)` and its `F`
`floor(F × L′ / L)`, so the pool keeps at least its floor rate and the borrower never pays more than its
bid rate. Otherwise it is refunded and the walk goes on, since a smaller bid below may still fit. A round
has at most one tail fill. This closes the oversized-bid attack: decoys cannot be larger than `T`, so they
fit and pay. A request standing from before a cut of `T` (with `L + S > T`) is decided the same way, with
no top-up. Up to one `L_min` can idle in a round when what is left after the last whole loan is under
`L_min` and no winner has room.

**A borrower may cap its stake.** The elector pays nothing on a validator's stake above `max_factor`
times the smallest elected stake, and a top-up past it would earn nothing.
Every request therefore carries `max_stake`, the most it will stake in total (loan + accrue +
collateral, own stake included), or 0 for no cap. `decide_loan_requests` stops that loan's top-up at `max_stake - loan_amount -
stake_amount`. A non-zero `max_stake` below the stake ceiling `T` is raised to `T` at the bid, so the cap
only limits a top-up above `T`. The field is required in `request_loan_v2`;
request cells packed before it existed end without it and read as uncapped. See
`docs/specs/2026-09-26-request-stake-cap.md`.

**The leftover is water-filled.** What a capped loan cannot take goes on to the accepted loans that
still have room, so nothing is left unlent while one of them could take it. It is done in the same
single pass: `accepted` is keyed by room per GRAM of loan, then address, and walked upwards; each loan
is offered `left × loan / remaining_loans` and takes that or its room, whichever is less. While no cap
binds that ratio never changes, so every loan gets exactly its proportional share; once one binds, its
excess stays in `left` for the loans after it, which have more room per GRAM by construction. A loan
that fails the fine check (whole room or none) takes nothing and its share flows on the same way. Only when
every accepted loan is full does anything stay on the balance for the next round.

**The auction has floors.** Three governor-set values, set together with `set_auction_floors_v2`, are
applied in `request_loan_v2`:

- the pool floor rate `r_pool`, described above. It replaces `min_efficiency` and no longer refuses a
  bid. It sets what every loan owes the pool at least, per GRAM lent. It changes only in the fee-change
  window, like the minimum seat rate below. 0 is off.
- `min_request_stake` (whole GRAM): since the loan size limits it is the minimum loan `L_min`, which
  bounds the loan alone and also fixes the stake ceiling `T` (see *Loan size limits* above). It must
  be above 0.
- the third value, once `stake_cap_floor`, is retired and must be sent as 0. The raise of a small
  `max_stake` is now to `T`.

The contract cannot see the next election's floor or limit when a request arrives, so `L_min` is the
governor's to keep current. See `docs/specs/2026-09-28-auction-floors-and-forced-accrual.md` and
`docs/specs/2026-12-12-loan-size-limits.md`.

The old ops `request_loan`, `set_seat_fee` and `set_auction_floors` are refused with `err::invalid_op`.
The units of the new setters differ from the old ones, so a multisig transaction built with the old
units fails and does not set a wrong value.

**The auction has a soft close.** Bids stop at the close, the later of the base close and the stored
close, where the base close is four hours before `participate_since` (`auction::base_close_before`).
An accepted bid in the last 15 minutes before the close (`auction::extension`) moves the stored close
to the smaller of 15 minutes after now and `participate_since`. So an outbid borrower always has 15
minutes to answer, and the last move before `participate_since` costs a sniper about sixteen paid
requests. In a round nobody has bid in yet, the first bid after the base close opens such a window. The
stored close lives in the open participation's `stake_held_until` slot. `get_auction_close` returns it
without the reader knowing that.

From the close until `participate_since`, every `request_loan_v2` is refused with exit 201 and
bounced: a new bid and a revision of a standing request alike, whatever it asks for. The refusal
comes before any state is written, so the standing request is unchanged. Before the close a revision
may move in any direction and is priced at the current reward share, borrower fee rate and pool floor
rate, and checked against the minimum seat rate, like a new bid.

In the last window, the last 15 minutes before `participate_since`, nobody could answer an extension, so
a revision may not lower its loan or its exact seat fee rate (`seat_fee × old_loan_amount` below
`old_seat_fee × loan_amount` is refused with 201). New bids and revisions that keep or raise both still
land. A borrower that raises its loan there keeps its rate by rounding the new seat fee up.

Shrinking after the close is gone. It let a bidder fill the pool before the close and cut its loan once
nobody could answer, which left the room idle. The tail fill in `decide_loan_requests` now lends a loan
that late withdrawals made too large what is left, with no message from its borrower. See
`docs/specs/2026-11-17-soft-close-four-hours.md` and
`docs/specs/2026-12-14-close-ends-revisions-and-halter-min-loan.md`.

### The borrower fee

`borrower_fee` (out of 65535) charges the borrower a share of their **contractual** reward,
`reward * borrower_reward_share / 65535`, and sends it in GRAM to the hardcoded `burner`
address, whose proceeds buy HPO on the open market and burn it. See
`docs/specs/2026-08-31-borrower-fee-hpo-burn.md`.

Three properties are worth knowing before changing anything near it:

- **It is charged on top of the pool's take, never carved out of it.** The fee comes out of
  `stake_amount` — the borrower's own funds — so `treasury_reward`, `new_coins` and the
  exchange rate are untouched. This is what distinguishes it from `governance_fee`, which
  reduces what reaches stakers. Priority on recovery is punishment, then the pool, then the
  burner, then the borrower.
- **The base is the contractual share, not the realised one.** Bidding `min_payment` at or
  above the reward drives a borrower's *realised* take to zero through the
  `max(min_payment, ...)` clamp, but not their contractual share, so that route pays the fee
  from collateral rather than escaping it. Basing it on `treasury_reward` instead would close
  one more case — `borrower_reward_share = 0` — but would impose a hard ceiling of
  `share/(255-share)`, putting every useful rate in a sliver at the bottom of the range. On the
  contractual share the parameter is self-limiting: 65535 takes the whole reward and no
  collateral. `fee::min_burn` (1 GRAM) is the floor that keeps a zero-share bid paying
  something.
- **The rate is snapshotted into each request.** `borrower_fee` is read at recovery, but from
  the request, not the loan config — so `set_borrower_fee` cannot reprice a committed loan. There
  is no window in which no participation is mid-flight, so this had to be structural rather
  than a matter of timing the governance call.

### The seat fee

The seat fee is what a winning borrower pays Hipo for its loan. It is the borrower's bid (see *The bid is
a seat fee* above), stored in the request's `seat_fee` slot (left as bid by a top-up, scaled down by a tail fill), and
sent at recovery in a `take_seat_fee` message to `seat_fee_recipient`, a basechain address the governor
sets together with the minimum seat rate (`set_seat_rate`, at most `fee::max_seat_rate`, 1,000,000
nanoGRAM per GRAM lent, which is 1,000 GRAM per million). See `docs/specs/2026-12-09-seat-fee-auction.md`,
which replaced the flat fee of `docs/specs/2026-12-01-seat-fee.md`.

- **There is a minimum rate.** A bid with `seat_fee × 10^9 < min_seat_rate × loan_amount` is
  refused with `err::seat_fee_too_low` (114) and its collateral bounces. The rate is stored in the
  `loan_config` slot that held the flat fee, which keeps the name `seat_fee` in storage. It and the pool
  floor rate change only in the fee-change window, when no request can land for the open round: from
  its close or `participate_since`, whichever comes first, until the round starts
  (`err::seat_fee_change_window`, 113). A raise of the minimum loan lands only outside that window. A
  change of the recipient alone, or a lowering of the minimum loan, is allowed at any time.
- **It is charged last.** At recovery the order is punishment, the pool, the burner, the seat fee, then
  the borrower, and the fee is `min(collateral left, F)`. So `treasury_reward`, `new_coins`, the
  exchange rate, the deposit price and the burn are exactly what they would be with no fee, and the fee
  only ever takes what the borrower would otherwise get back.
- **It is committed at request time.** `request_loan_v2` requires collateral covering
  `m + burn floor + F + max punishment`, so a bid it cannot pay is refused with 102. The top-up leaves `m` and `F` as they
  are, and its size is limited so the collateral still covers the fine (see *The room a loan has for a
  top-up*).
- **Every staked loan pays it**, including one whose stake the elector rejects, so winning loans with
  stakes the elector will refuse costs the fee each time.
- **Its delivery is Hipo's cost.** The send's forward fee comes out of the unreserved balance, that is out
  of `take_profit`, not out of `reward` or the request fee. If the send fails (`ignore_errors`) or the
  recipient is `addr_none`, the fee reaches the governor in `take_profit`.
- **The upgrade refunds standing bids.** The migrator `seat_auction` returns the collateral of every
  request in every open participation and removes those participations, since their keys and meanings
  are the old ones. It refuses to run inside a decide chain or from an hour before the next round's base
  close. See `scripts/upgrade_treasury.md`.

## Deposit flow (`deposit_coins`)

See `graphs/02.*`. The deposit fee is dynamic (`get_treasury_fees`); the deposited amount is
reserved and the remainder returned as gas excess. A deposit that would mint zero tokens at
the deposit price below (dust below one token nano-unit) is rejected with
`err::deposit_too_small` before any state change, so it cannot become a silent donation to
the pool.

A deposit always mints at once, through the parent, at the price after the owing rounds settle:

    tokens = coins * total_tokens / (total_coins + P_net)

A round that is `distributing`, `staked`, `validating`, `held` or `recovering` *owes* its reward.
Each participation stores a `pending_take`, the sum of its loans' pending takes `k` (below), each at
least the loan's pool floor `m`. It is added in `decide_loan_requests`, as each loan enters accrued, and
removed in `recover_stake_result`, as each loan is recovered, with `k` worked out again from the stored
request and the participation's pricing rate. `P` is the sum of `pending_take` over the owing participations, and
`P_net = P - P * governance_fee / 65535`, because `recover_stake_result` takes that fee from the take.
`get_pending_take` returns `(P_net, deciding)`, computed by the same function the deposit uses, so a
quote and a mint cannot disagree.

**Why this price.** The coins of a deposit cannot be lent in a round whose lendable amount is already
fixed, so they take no part in that round's reward. Minting at `total_coins / total_tokens` would let a
depositor buy in just before the round settles, collect a share of a reward their coins never earned,
and unstake right after, at the expense of the existing holders. Counting the minimum reward the
owing rounds are already owed in the pool's value makes the depositor pay for it, so holding through
the settlement leaves the depositor's value unchanged and the holders whose coins were lent keep all
of the reward.

**Deposit pricing from recent rewards.** The pool floor `m` is set by hand and sat below the real take in
every back-tested round, so a timed deposit took the difference from holders. Since
`docs/specs/2026-12-12-deposit-price-from-recent-rewards.md` the pending take of a loan follows what the
network really pays:

- **Measured rates.** The treasury keeps `ρ_last` and `ρ_prev` in `loan_config`, in nanoGRAM per GRAM of
  weighted lent amount, `(L + A) × (65535 − b) / 65535` with `b` the borrower share stored in the request.
  When a round settles, the loans that were paid from their share of the reward (measured loans: elected,
  the pool's share of the reward above both their floor and 1 GRAM, since an unelected loan comes back
  with a little unspent gas) give a new rate, the pool's gain per GRAM of weighted lent amount grossed up
  by the governance fee. It is capped at a quarter above the higher of the last two rates, so one odd
  round cannot move the price far. `ρ_prev ← ρ_last ← new`. A round with no measured loan changes nothing.
- **Pricing rate.** When `distribute` opens a round for lending it fixes
  `ρ_p = ceil(max(ρ_last, ρ_prev, grossed floor rate) × (65535 + μ) / 65535)` in the participation, where
  `μ` is the margin (out of 65535, 1311 or 2% by default, at most 6554) and the grossed floor rate is
  `ceil(r_pool × 65535 / (65535 − reward_share))`. A later change of the margin or the rates does not
  reprice a round once it is open.
- **Pending take of a loan.** `k = max(m, ceil(ρ_p × (L + A) × (65535 − b) / (65535 × 10^9)))`.
- **The floor bounds the price.** A gift to an unelected loan's contract can make it a measured loan and
  pull the rate down, but it costs about the loan's floor take, and `ρ_p` never falls below the grossed
  floor rate. So the pool floor rate must never be set near 0 (deposit pricing spec, *Operating rule*).
- **The governor's setter.** `set_deposit_pricing` sets the margin, the two rates, or both; a part left
  out keeps its value. It is for seeding the rates after the upgrade and for a change in the network's
  reward that two rounds cannot follow. `scripts/setDepositPricing.ts` guards the rates against a typo.

The participation record gains a tail after `pending_take`: `ρ_p` (24 bits), `W` and `G` (coins), the
weighted lent amount and the pool's gain of the measured loans recovered so far. A record packed before
the tail reads 0, 0, 0.

**The decide window.** While a participation is `distributing`, its loans are still entering accrued,
so its `pending_take` is not complete. `deposit_coins` then throws `err::deciding_loans` (111). A
bounceable deposit bounces with its value to the sender; a non-bounceable one (sent to the `UQ…` form
of the address, or with bounce off) stays in the treasury as surplus, to be returned only by hand
through `withdraw_surplus`. Deposits should be sent bounceable. The window is the decision of one round's loans, about
0 to 3 seconds once per round. `get_pending_take` reports it in `deciding`, so an app can wait
instead of sending. A deposit is not retried by the treasury.

Deposits no longer mint bills: `total_staking` stays 0 and `retry_mint_bill` refuses a deposit bill
(`unstake? = false`). The `instant_mint` flag and its setter `set_instant_mint` (0x535b09d2,
retired, never reused) are removed; `get_treasury_state` still returns the `instant_mint` slot,
always true, so readers keep their shape.

A deposit sits in the treasury balance and *is* lendable in subsequent rounds (only rounds
starting after the deposit), which is consistent with the invariant: the depositor's tokens exist
before any of those rounds' rewards land.

## Unstake flow (`unstake_tokens` → `reserve_tokens`)

See `graphs/03.*`. Unstaking starts as a TEP-74 `burn` on the user's wallet, with an
optional custom payload selecting a mode (`unstake::*`):

- **auto (0)**: instant if the treasury has enough liquid GRAM, otherwise deferred via a
  bill to the end of the round.
- **instant (1)**: instant or rolled back.
- **best (2)**: always deferred to the end of the round, maximizing earned rewards.

Deferred unstakes reserve the tokens (`total_unstaking`), mint a bill on the **earliest**
non-open participation (so payout happens at the first opportunity), and pay out GRAM at the
rate current when the bill burns.

"Enough liquid GRAM" is the balance less three things the treasury cannot spend: the 10 GRAM
storage floor (`fee::treasury_storage`), the borrowers' collateral (`total_borrowers_stake`),
and the fees standing loan requests have prepaid for their rounds' message chains
(`total_request_fees`). That last one is money already paid to the treasury and already
committed: `process_loan_requests` and `recover_stakes` send it to the masterchain with no
`ignore_errors`, so spending it elsewhere would revert the transaction that needed it and leave
the round stalled. `distribute` and `calculate_min_coins` hold back the same amount, so lending
and `withdraw_surplus` cannot reach it either. See
`docs/specs/2026-09-20-prepaid-request-fees.md`.

## Governance and operations

Two privileged roles live in the treasury extension: the **governor** (parameter changes,
upgrades, surplus withdrawal, profit recipient) and the **halter** (emergency stop, and raising the assumed fine and the minimum loan, never lowering them). Key
operations, each with a graph and a script in `scripts/`:

- Governor handover is two-step with a 24-hour delay (`propose_governor` →
  `accept_governance`).
- `set_stopped` halts new deposits; `set_governance_fee`, `set_borrower_fee`, `set_seat_rate`, `set_auction_floors_v2`, `set_reward_share` and `set_rounds_imbalance` tune
  economics. `set_reward_share` sets the borrower's contractual share of every loan's reward, and
  therefore the pool's floor; borrowers do not bid it.
- Upgrades: `upgrade_code` for the treasury itself (see `scripts/upgrade_treasury.md` for
  the procedure), `proxy_upgrade_code` for the parent, and per-user wallet upgrades
  (`send_upgrade_wallet` / `migrate_wallet`) with `old_parents` allowing balances to merge
  from a previous parent.
- `gift_coins` donates GRAM to the pool (raises the rate for everyone).

### Who sends the externals

`participate_in_election`, `vset_changed` and `finish_participation` are the only messages that
advance a participation, and nothing on chain sends them. They are **unsigned externals**: each
handler runs its `throw_unless` checks before `accept_message()`, so anyone may send one, a
mistimed one is discarded in the compute phase at nobody's expense, and only a correctly timed one
costs the treasury a transaction. That is what makes an unauthenticated driver safe.

For a long time the only senders were borrower-operated machines, which meant the protocol advanced
only while somebody else's validator tooling was running. The comment above `get_treasury_state`
records what that cost once. A dedicated driver of last resort now runs alongside them —
[`HipoFinance/poker`](https://github.com/HipoFinance/poker), two instances, holding no key because
these three messages need none. It pokes at the first second each transition becomes legal, re-sends
once a second for ten seconds around it, and then retries every minute until the state moves; and
it treats a successful send as meaning nothing until the state itself changes. Borrowers still
poke; it is redundancy, not a replacement. See `docs/specs/2026-09-18-poke-service.md` and
`docs/specs/2026-09-21-burst-without-rereading.md`.

Two consequences are worth keeping in mind when changing anything near this. Because these messages
are unauthenticated, **`set_stopped` does not stop a round being lent**: `participate_in_election`,
`distribute` and `process_loan_requests` have no `stopped?` check, so a halted treasury still lends
the open round's already-placed requests when someone pokes it during the election window. Anyone
may do that, so halting does not close it. What *is* true is that `request_loan_v2` does check
`stopped?`, so a halted pool gains no new requests, and that `distribute` refunds every request
instead of staking it once `elected? | too_late?` holds. The poke service uses that: while
`stopped?` is set it defers `participate_in_election` to the refund branch, so the round is retired
and its borrowers' collateral returned without the pool lending.

Note carefully what `participate_until` is, because it reads like a guard and is not one.
`participate_in_election`'s guards are `state == open` and
`now() >= min(participate_since, round_since)`, and both run before `accept_message()`.
`participate_until` is read afterwards, inside `distribute`, with the message already accepted and
the state already committed — so sending early against it does not throw, it takes the staking
branch. Anything timing itself against that boundary needs a margin, because `now()` there is the
`gen_utime` of whichever block collated the message and can precede the send. Withholding the message instead
would strand that collateral for as long as the halt lasted. And the retries (`retry_recover_stakes`, `retry_burn_all`,
`retry_mint_bill`) are deliberately *not* automated: they are internal, governor-or-halter gated,
and `retry_burn_all` encodes a judgment that belongs to a person.

### Repairing a wedged burn chain

A round's bills burn as a chain: the collection sends `burn_bill` to bill *i*, and only the
returning `bill_burned` drives `burn_next` on to *i+1*. Nothing else ever advances it, so if
one link fails to answer, the round stops in `burning` with `total_staking` /
`total_unstaking` still counting the bills that never settled. A link can fail because the
bill was already burned (`burn_bill` throws `err::stopped` on a second try), because it was
counted in `next_item_index` but its `assign_bill` aborted so the account was never
initialised, because the collection's own `bill_burned` transaction aborted after the bill
had already committed `revoked_at`, or because the bill was reaped for storage after an
earlier burn. In every case the message is non-bounceable, so the collection is never told.

A wedged round holds nothing else back — `burning` satisfies neither `owes_reward?` nor
`holds_bills?`, so later rounds proceed normally — but it occupies a participation slot and
its bills can never be paid. Repair it in this order:

1. Read `next_item_index` from the collection's `get_collection_data`, and walk
   `get_nft_address_by_index` to find the first bill that is uninitialised, or revoked but
   never settled.
2. Confirm from the treasury's history whether that bill's `mint_tokens` / `burn_tokens`
   ever arrived. `revoked_at` proves the bill burned; it does **not** prove the treasury
   settled it.
3. If it never settled, re-create it with `retryMintBill.ts` using the original
   `(round_since, amount, unstake?, owner, parent)` — **first**, while the round is still
   `burning`. `retry_mint_bill` accepts that state precisely so the hole can be patched
   before `last_bill_burned` deletes the participation and strands it. It appends at
   `next_item_index`, which is fine: settlement is keyed by the owner and amount recorded on
   the bill, not by its index.
4. Only then run `retryBurnAll.ts` with `start_index = i + 1`.

Never restart a partially burned round at index 0: bills that already burned throw, and
bills reaped for storage swallow the message, wedging the chain again. Never pass a
`start_index` at or past `next_item_index` — that fires `last_bill_burned` immediately and
deletes the participation with every remaining bill unburned. The script refuses both.

Worth monitoring: a participation sitting in `burning` whose collection has seen no activity
for several blocks. That alert is what turns this from a silent loss into a repair.

### Bypassing the reward-ordering barrier

`burn_ready_participations` releases settled rounds in ascending `round_since` order and
stops at the first round that still owes a reward (`owes_reward?`, states 1–5). That barrier
is what deferred unstakes depend on: a deferred unstake is paid at the rate when its bill burns, so
it stops a later round's bills from burning at a rate that has not yet booked an older round's reward,
which would underpay those unstakers and leave the difference with the remaining holders. It is also
what keeps the published rate window exact (see *The rate window*). `retry_burn_all` deliberately steps over that barrier when it is
run on a round in `ready_to_burn`, because its job is to unstick a round that is permanently
stuck and would otherwise hold every later round's bills forever. Overriding the barrier is
safe exactly when the older round can no longer book anything; it is unsafe when the older
round is merely still validating, because bypassing the barrier there reopens the same
ordering hole it exists to close.

> Do not run `retry_burn_all` on a round in `ready_to_burn` without first confirming that no lower `round_since` is still in states 1–5
> (`owes_reward?`).

Check this with `scripts/showState.ts` before retrying: every round below the one being
released must be either absent from `participations` or already past `recovering`.

`retry_mint_bill` also accepts a round that is already `burning`, but for an unrelated reason
— that is the repair window described above, not an override of this barrier. A round only
reaches `burning` once its own reward is settled, so a re-minted bill cannot capture an older
round's reward and this rule does not apply to it.

The treasury's persistent state is split three ways to keep gas low on hot paths:

- **The root** (`save_data` / `load_data`): the accounting counters, `parent`, `participations` and the
  `stopped` flag. Every transaction loads and stores it.
- **The loan config** (`unpack_loan_config` / `pack_loan_config`), a ref in the root: the settings
  only the loan side reads — `governance_fee`, `borrower_fee`, `reward_share`, `rounds_imbalance`, the
  three auction floors (the pool floor rate among them), the minimum seat rate in the `seat_fee` slot, `seat_fee_recipient` — and `loan_codes`. Only the lending handlers open it (`request_loan_v2`, the
  decide chain, `process_loan_requests`, stake recovery, `send_message_to_loan`), for one cell load
  each. Being a root field, it is written back by `recv_internal`'s trailing `save_data()`, so a setter
  cannot forget to persist it. A new loan-side field belongs here; the cell has about 880 bits and
  three refs free.
- **The extension** (`pack_extension` / `unpack_extension`): the rate window, the two roles, and the
  collection and bill code dicts. Its refs are all taken, and its bits fit even at varuint16's maximum
  rate.

See `docs/specs/2026-09-29-loan-config-cell.md`. **Any upgrade must keep the stored data layout
compatible or migrate it explicitly.**

### The rate window

Four fields describe how fast the pool is growing: `previous_rate` and `current_rate` bracket a
window, `window_duration` is its span in seconds, and `last_settled_round` is the highest round
whose reward is in `current_rate`. They are deliberately not a round length and not a per-round
delta. All four are written in exactly one place — `burn_ready_participations`, once per scan —
and that is what makes them exactly paired.

**Why at the barrier and not at settlement.** Settlement is not ordered. When the elector rejects a
whole round's stakes, `new_stake_error` runs `recover_stake_result` within seconds, so a newer round
can settle while an older one is still validating. A snapshot taken at settlement therefore pairs a
delta from one event with an interval from another; the rejected round used to publish a spurious
0% against a two-round interval, and it sat there for about a round. At the barrier there is no such
gap: a round only reaches `ready_to_burn` with its own reward already in `total_coins`, and
`owes_reward?` guarantees nothing under the released run still owes one. So the growth across a
release is exactly the reward of the rounds it released, and the span is exactly theirs.

Note which half has to wait. Deferring the *reward* instead — parking each round's rate update to be
released in order — over-reports, because `total_coins` is credited per loan recovery rather than at
settlement, so a deferred per-round snapshot captures rewards booked after it should have been
taken. Only the snapshot can wait; the reward cannot.

**Why the window is two releases wide.** `rounds_imbalance` lets one round chain lend more than the
other, so the reward booked per release alternates and a one-release window sawtooths every round —
live, that was roughly ±7.6% about the mean, twice a day. Two releases always cover one high chain
and one low chain, so the published figure is level. Sliding it needs three observations, not two:
at release *N* the window starts at *N-2*, and rolling forward needs *N-1*, which the pair never
held. `mid_rate` and `mid_round` are that third observation. `previous_rate`'s own round is not
stored because it is derivable as `last_settled_round - window_duration`.

Every released round advances the window, including one that lent nothing and reached the barrier
straight from `process_loan_requests`. Over a two-release window that is the honest reading rather
than a dilution: the window then spans one lending round and one idle one, which is what keeps the
figure level when liquidity only covers every other round, and it lets a pool whose borrowers are
bidding but which is lending nothing report zero growth while it is happening. A pool with no
`request_loan_v2` at all creates no participation, so nothing is released and the window simply freezes.

`mid_rate` and `mid_round` are stored immediately after `last_settled_round`, with the pair they
describe, and returned **last** by `get_treasury_state`. Those are separate decisions: nothing off
chain parses the extension cell, so grouping there is free, while the tuple is an interface every
reader indexes by position.

The three rates are `store_coins`. A fixed `uint64` was specced and reverted: at the bound the coin
supply actually imposes — dead shares pin `total_tokens`, so the rate cannot pass ~5.9e17 — it saves
twelve bits and turns an over-large rate from a cell that widens into a `store_uint` that throws
inside `pack_extension`. The comment above `pack_extension` carries the budget.

`get_treasury_state` returns the tuple in storage order — root fields as `save_data` writes them,
then extension fields as `pack_extension` does — so it now covers everything the treasury stores,
`deficit` included, and an integrator can check the list against the layout rather than a changelog.
That tuple is ABI, and two rules govern it. It is **append-only**: a field is never inserted and
never moved, so an index that means something today means the same thing forever. And it is
**complete**: everything the treasury stores appears in it, which is what let `get_deficit` be
deleted.

It has 39 values since the loan size limits, share-only top-up and deposit pricing release: indices 35 to
38 are `ρ_last`, `ρ_prev`, the margin `μ` and the assumed fine part `f_g`, read as −1 by the wrapper from a
treasury that returns 35. The participation records in the dictionary at index 7 grow by a tail after
`pending_take`, and `loan_config` by the same four values after the seat fee recipient. Index 29 keeps its
position and now means the minimum loan, and index 30 (once `stake_cap_floor`) is retired.

It deliberately does *not* mirror storage order any more. Putting `deficit`, `round_duration` and
`last_settled_round` in their storage positions rather than at the end was a breaking change for every
reader that indexes the tuple, and the census in `scripts/upgrade_treasury.md` records what it cost —
four readers broken, three of them on no checklist. The mirror bought only the ability to check the
tuple against the layout, which an integrator cannot do anyway, so it was given up rather than paid
for again. **Append.** The rollout checklist is a floor, not the population: this getter is documented
publicly and read through a published SDK, so it has readers nobody here can enumerate.

## Testing

Tests run on `@ton/sandbox` with a mock elector (`wrappers/elector-test`) and cover flows
end-to-end (`Wallet`, `Loan`, `Governance`, `Access`, `Large`), getters, and gas bounds.
`MaxGas.spec.ts` and `MinGas.spec.ts` pin worst-case and minimum fees — if a change moves
gas costs, those expectations (and the fee constants in `imports/`) must be revisited
deliberately, not just updated to make tests pass.
