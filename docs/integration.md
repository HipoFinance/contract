# Hipo Integration

Hipo liquid staking protocol can be integrated in other tools and applications like Ton wallets and other protocols.

## Smart Contracts

There are different smart contracts involved in the protocol, so let's first have a quick recap.

### Treasury

This is the main smart contract of the protocol. All GRAM coins are deposited here and then given as loans to borrowers. Treasury address:

> `EQCLyZHP4Xe8fpchQz76O-_RmUhaVc_9BAoGyJrwJrcbz2eZ`

### Parent

This is the jetton parent/minter/master smart contract. All communication between wallets and treasury go through this smart contract. Current parent address:

> `EQDPdq8xjAhytYqfGSX8KcFWIReCufsB9Wdg0pLlYSO_h76w`

### Wallet

It's a jetton wallet implementation with some custom behavior and extra data fields. Each user has its own instance of wallet, deployed at a separate address.

### Loan

Loans are given to borrowers using this smart contract which safeguards the loans. New instances of it are deployed on masterchain for each round of validation.

### Bill

Some operations cannot happen instantly. For example, unstaking hGRAM while funds are already staked in the Elector smart contract must wait until the end of the validation round. In these cases, an SBT, which is a non-transferrable NFT, is created and assigned to the user.

### Collection

Each bill is a child of an NFT collection, which is also created for each round of validation.

### Librarian

Some of the above contracts are implemented using the library feature of Ton blockchain. Librarian is used to help with their deployments, and paying for their storage.

## Deposit and Stake

To earn staking rewards, a user must deposit some GRAM coins which are then automatically staked from the next round. Here is the TL-B description:

```tlb
deposit_coins#3d3761a6
    query_id:uint64
    owner:MsgAddress
    coins:Coins
    ownership_assigned_amount:Coins
    referrer:MsgAddress
        = InternalMsgBody;
```

This message must be sent to the **treasury** contract.

- `owner`: The address of the receiver of hGRAM tokens. Wallets can set it as `addr_none$00` which will use the address of the sender. Other protocols integrating with Hipo can specify the address for the user that will receive the hGRAM tokens.

- `coins`: The GRAM amount to deposit. If it's set to zero, the stake fee is automatically deducted from the incoming value and the rest will be used for deposit. Wallets can set this amount to the entered value in the interface to be more precise and return the excess gas to the user.

- `ownership_assigned_amount`: A deposit always mints hGRAM at once and no SBT is generated, so this field is not used and can be set to zero.

- `referrer`: An address that may receive referral rewards at some future date. Can be set to `addr_none$00`.

So, the simplest message to deposit and stake is 0x3d3761a6 followed by 64+2+4+4+2 zeros. Attach some GRAM coins and as long as the attached value is enough to cover fees, the operation will succeed.

A deposit always mints at once, at the price after the rounds that still owe their reward settle:

    tokens = coins * total_tokens / (total_coins + pending_take)

where `pending_take` is the value `get_pending_take` returns (see *Reading the Pending Take* below). It is not the plain rate `total_coins / total_tokens`. A depositor who holds through the settlement keeps the value of the deposit, and the reward of the rounds already lent stays with the holders whose coins earned it.

Note that a deposit too small to mint at least one token nano-unit at this price (i.e. `coins * total_tokens / (total_coins + pending_take)` rounding down to zero) is rejected with exit code `110` (`deposit_too_small`); if the message was sent bounceable, it bounces and the attached value returns to the sender.

A deposit is also rejected with exit code `111` (`deciding_loans`) while any participation is `distributing`, that is, while the treasury decides a round's loans. That takes about 0 to 3 seconds once per round. As with `110`, a bounceable message bounces and the attached value returns to the sender. **Send deposits bounceable** (the `EQ…` form of the treasury address, bounce on): a non-bounceable deposit that is refused stays in the treasury as surplus, and only governance can return it by hand. Contracts that deposit must handle the bounce. A wallet or app can read `deciding` from `get_pending_take` and wait instead of sending.

## Unstake and Withdraw

To unstake hGRAM and receive the corresponding GRAM, the owner must send an unstake message:

```tlb
unstake_tokens#595f07bc // originally named 'burn'
    query_id:uint64
    tokens:Coins
    return_excess:MsgAddress
    custom_payload:(Maybe ^Cell)
        = InternalMsgBody;
```

This is the `burn` message in TEP-74, and it must be sent to jetton **wallets** of the owning users, by themselves.

- `tokens`: The amount to unstake. Must be greater than zero and less than or equal to hGRAM balance.

- `return_excess`: The extra gas will return to this address. It must be either set to the address of the `owner` or set to `addr_none$00`. No other address will be accepted here, it has more restrictions than TEP-74.

- `custom_payload`: Can be `nothing$0` to use the default configurations, or can be set to `just$1` a cell with 2 fields:

  - `mode:uint4`: The unstake mode. Can be `0`, `1`, or `2`:
    - `0`: Auto: If funds are available, the withdrawal will be done instantly, otherwise, it will be done after the current round of validation.
    - `1`: Instant: If funds are available, the withdrawal will be done instantly, otherwise, it will be rolled back.
    - `2`: Best: The withdrawal will always happen after the current round of validation finishes to maximize earned rewards.

  - `ownership_assigned_amount:Coins`: The amount to forward when an SBT is assigned to the user. If set to zero, no `ownership_assigned` notification message will be sent.

## Reading Deposit Fee

In Hipo, fees are calculated dynamically, using the current network configuration. To find the current deposit fee, use the get method of **treasury** `get_treasury_fees`. It takes a parameter for `ownership_assigned_amount` which is currently not used and can be replaced with zero. It returns three integers:

1. `loan_fee`: The minimum fee required for requesting a loan.

1. `deposit_fee`: The minimum fee required for deposit and stake.

1. `unstake_all_fee`: The fee needed for the text-based interface to unstake all tokens.

Alternatively, you may just send a fixed amount as long as it's greater than the current deposit fee. The remaining gas value will return to the user's wallet.

## Reading Unstake Fee

To find the current unstake fee, use the get method `get_wallet_fees` of **wallet** with no parameters, which returns:

1. `send_tokens_fee`: Minimum fee for sending hGRAM to another user, with an empty payload.

1. `unstake_tokens_fee`: Minimum fee required for sending an unstake request.

1. `upgrade_wallet_fee`: Minimum fee required when trying to upgrade the wallet to the latest version.

1. `wallet_storage_fee`: Minimum storage fee required for storing the wallet.

Alternatively, you may just send a fixed amount as long as it's greater than the current unstake fee. The remaining gas value will return to the user's wallet.

## Reading Wallet Address

To find the address for an hGRAM wallet address, use the get method `get_wallet_address` of **parent** and send the user address as the only parameter.

## Reading hGRAM Balance and Unstake Amount in Progress

Use the get method `get_wallet_state` of **wallet** with no parameters, which returns:

1. `tokens`: Balance of hGRAM tokens.

1. `staking`: A dictionary for staking in progress (which is currently not used).

1. `unstaking`: Total amount of unstaking tokens in progress, waiting for the end of the validation round.

## Reading Current State of Treasury

Use the get method `get_treasury_state` of **treasury** with no parameters, which returns these fields in this order:

1. `total_coins`: Total GRAM coins staked in the protocol. Includes 10 GRAM backing the protocol's permanently locked *dead shares*, so it is always positive.

1. `total_tokens`: Total hGRAM tokens issued in the protocol. Includes the dead shares: tokens worth 10 GRAM (at the rate they were minted) owned by no wallet and never burnable, so it is always positive and permanently exceeds the jetton total supply reported by **parent**'s `get_jetton_data` (which counts only wallet-held tokens).

1. `total_staking`: Total GRAM coins that are in the process of being staked. Deposits always mint at once, so it is always zero.

1. `total_unstaking`: Total hGRAM tokens that are in the process of being unstaked. These will be processed after the current round of validation is finished.

1. `total_borrowers_stake`: Total GRAM coins that borrowers provided to take a loan.

1. `deficit`: Total GRAM that defaulting borrowers walked away with, since the governor last cleared the counter. The exchange rate never moves down for a loss, so this is where an uncovered shortfall is recorded instead; `total_coins` keeps its full claim and the governor tops the treasury back up by hand.

1. `parent`: The address of the current hGRAM parent/minter/master contract.

1. `participations`: A dictionary containing data for active participation in election and validation rounds.

1. `rounds_imbalance`: A value to change the balance of GRAM coins dedicated to odd and even rounds of validation.

1. `stopped`: Whether the protocol is stopped or not. When stopped, no new loans or deposits will be accepted, however, unstakes and finalizing of rounds will happen as always.

1. `instant_mint`: Always true. The flag is removed and deposits always mint at once; the slot is kept so the tuple keeps its shape and readers do not break.

1. `loan_codes`: The codes of loan smart contracts. It's a dictionary to gradually upgrade the codes while already participating in previous rounds.

1. `previous_rate`: The exchange rate at the start of the published window, multiplied by one billion.

1. `current_rate`: The exchange rate at the end of it, multiplied by one billion.

1. `window_duration`: The number of seconds `previous_rate` took to grow into `current_rate`. This is **not** the length of a round. The window spans **two** of the treasury's rate observations, so in normal operation it is about two rounds long, and it widens further across rounds in which nothing was lent. Use it as the denominator when annualising the rate pair — see *Calculating APY of hGRAM* below. Formerly named `round_duration`, when the window was one observation wide.

1. `last_settled_round`: The start time of the most recent validation round whose reward is included in `current_rate`. Compare it against the current round to tell how fresh the rate pair is; it only ever moves forward.

1. `halter`: The address of the halter who can stop the protocol, i.e. setting the stopped flag, who may raise the assumed fine but never lower it, who may retry stake recovery (`retry_recover_stakes`) and the parked batch (`retry_settle_parked`). Only the governor may send `set_loan_limits`, `retry_burn_all`, `settle_lost_loans` and `send_message_to_loan` (a pull of a loan, in every state).

1. `governor`: The address of the governor who can upgrade the protocol, and will receive the protocol fees.

1. `proposed_governor`: An optional cell containing the time and the address of a newly proposed governor, who can accept governance after the specified time.

1. `governance_fee`: The governance fee, taken after each round of validation.

1. `borrower_fee`: The borrower fee, out of 65535 of each borrower's contractual share of a
   round's reward (`reward * borrower_reward_share / 65535`). It is charged **on top of** what the
   pool receives, out of the borrower's own funds, so it never reduces `treasury_reward` and never
   affects the exchange rate. Zero disables it. The rate in force is snapshotted into each request
   when it is made, so changing it never reprices a loan already committed.

1. `collection_codes`: The codes of collection smart contracts. It's a dictionary to gradually upgrade the codes while already participating in previous rounds.

1. `bill_codes`: The codes of bill smart contracts. It's a dictionary to gradually upgrade the codes while already participating in previous rounds.

1. `old_parents`: The list of old parent/minter/master smart contract addresses, which the treasury will accept to upgrade their wallets to the latest/current parent.

1. `mid_rate`: The exchange rate at the middle of the three observations the window slides over, multiplied by one billion. Bookkeeping rather than something to publish: it is what lets `previous_rate` lag two observations instead of one. Most readers should ignore it. It is returned here, at the end, even though the treasury stores it next to the rate pair — this list is append-only, and where a field sits in storage does not decide where it appears in the tuple.

1. `mid_round`: The start time of the validation round that middle observation was taken on.

1. `reward_share`: The borrower's contractual share of every loan's reward, out of 65535, set by the protocol and snapshotted into each request. The pool receives at least `reward × (65535 − reward_share) / 65535` from every loan.

1. `total_request_fees`: The request fees prepaid by standing loan requests and not yet spent, held on the balance for them.

1. `min_efficiency`: Retired. It reads 0 since the seat fee auction, and the 24 bits behind it hold the old governor-set pool floor rate, which the code no longer reads (kept for a rollback; index 34 is now the floor from the measured rates). Before that release it was the auction's rate floor: `request_loan` refused a bid whose efficiency, the first part of its sort key, `(min_payment >> 30) × 1000 / (loan_amount >> 40)`, was below it.

1. `min_request_stake`: The minimum loan `L_min`, in **whole GRAM** (not nanoGRAM). `request_loan_v2` refuses a bid whose `loan_amount` is below it (exit code 102). The stake ceiling `T`, the most a borrower may stake (loan + collateral), is computed from it: `T = min(floor(L_min × 10^9 × max_stake_factor / 65536), max_stake, maximum stake × 10^9)`, with `max_stake_factor` and `max_stake` from network config 17 and the maximum stake from index 30. On mainnet the first term is 4.5 × `L_min`. Before the loan size limits release this was the least loan + collateral; the slot and the name are the same, the meaning changed.

1. `max_stake_limit`: The stored maximum stake (loan + top-up + collateral), in **whole GRAM**, 0 for none. It is the stored limit, not the computed ceiling `T`: read `T` as above, where this is the third term. Its slot held the retired `stake_cap_floor`. A treasury that never called a setter since the loan size limits release can still hold the old bits there (2,500,000), which the recovery release reads as a maximum stake. Check that the index reads 0 before upgrading to it, and update every reader that computes `T` from index 29 before the governor or the halter sets a non-zero value: a reader that is not updated keeps the old formula, so it may build a bid over the stored limit, which `request_loan_v2` refuses with exit code 109. A non-zero `max_stake` below `T` is raised to `T`.

1. `seat_fee`: Retired. It reads 0 since the seat fee auction, and the slot behind it holds the minimum seat rate (index 33). Before that release it was the flat fee, in nanoGRAM, a borrower paid per staked loan.

1. `seat_fee_recipient`: The address the seat fee is sent to, `addr_none` (read as null) until the governor first sets the fee.

1. `min_seat_rate`: The least seat fee rate a normal bid may offer, in nanoGRAM per GRAM lent. 50,000 is 50 GRAM per million GRAM lent. `request_loan_v2` refuses a bid with `seat_fee × 10^9 < min_seat_rate × loan_amount` with exit code 114. 0 is off. Appended at index 33.

1. `pool_floor_rate`: What every loan owes the pool at least, in nanoGRAM per GRAM lent, the same for every loan. Since the measured floor it is not set by the governor but worked out from the measured rates: `ceil(max(last_measured_rate, previous_measured_rate) × (65535 − reward_share) / 65535)`, 0 while there is no measured history. Each request stores the pool's take of that rate applied to its loan, rounded up (`muldivc(index 34, loan_amount, 10^9)`), as the pool floor (`get_loan_request`'s third value), so `ceil(index 34 × loan / 10^9)` equals `min_payment` exactly. The floor moves when a round settles, also while bids for a later round are open: a standing bid keeps the `min_payment` it was placed with, so compare a standing request with its stored `min_payment` (or with `ceil(index 34 × loan / 10^9)` at the time of the bid) and do not resend a bid only because index 34 changed. Read it just before each new bid. A settlement raises it by at most 25% and lowers it by at most 10%. Appended at index 34.

1. `last_measured_rate`: The deposit pricing's last measured rate: what the loans of the most recently settled round paid the pool, in nanoGRAM per GRAM of weighted lent amount (`(loan_amount + accrue_amount) × (65535 − borrower_reward_share) / 65535`), before the governance fee. 0 when none is known. Appended at index 35.

1. `previous_measured_rate`: The measured rate of the round before. Appended at index 36.

1. `margin`: The markup the deposit price adds to the higher of the two measured rates, out of 65535. 1311 (2%) by default, at most 6554 (10%). Appended at index 37.

1. `assumed_fine`: The governor's floor under config 40's proportional fine part, in 2^-32 per nanoGRAM, used only to size top-ups. 0 by default, 2^32 − 1 turns top-ups off. Appended at index 38.

> **This list is append-only.** A field is never inserted into it and never moved, so an index that means something today means the same thing forever. That rule is newer than the list: `deficit`, `round_duration` and `last_settled_round` were once *inserted* at their positions above so the list would mirror the treasury's storage layout, which shifted every reader indexing by position and broke several. `mid_rate` and `mid_round` were therefore **appended** — the list went from 24 values to 26, positions 0–23 are exactly what they were, and a reader that divides by the interval field keeps working with no change and simply sees a steadier number. `reward_share`, `total_request_fees`, the three auction floors, the two seat fee fields and the two seat auction rates were appended the same way, one release at a time. `get_treasury_state` has 39 values since the loan size limits, share-only top-up and deposit pricing release, and a reader that checks the length must expect 39 (a treasury before it returns 35, and one before the seat fee auction 33). The list is also complete: everything the treasury stores is here, which is why the `get_deficit` method was removed when `deficit` joined it.

## Reading Times

Calling the get method `get_times` of **treasury** with no parameters, returns a list of important times (in UNIX seconds) for the protocol in this order:

1. `current_round_since`: The start time of the current validation round.

1. `participate_since`: The start time that a message to trigger participation in elections can be sent.

1. `participate_until`: The end time that a message to trigger participation in elections can be sent.

1. `next_round_since`: The potential start time of the next validation round.

1. `next_round_until`: The potential end time of the next validation round.

1. `stake_held_for`: The duration that the staked amount will be held to process complaints.

## Reading the Auction Close

Loan requests have a soft close. Call `get_auction_close` of **treasury** with the round start time
(`next_round_since`). It returns four values:

1. `status`:
    - 0: nobody has bid in this round yet. Anyone may bid until `participate_since`. A first bid
      in the last 15 minutes before `base_close`, or after it, sets the close to 15 minutes after
      that bid.
    - 1: the round is open: new bids and revisions are taken while `now < min(close, participate_since)`,
      and nothing from `close` on.
    - 2: any other round, or a round past `open`. Nobody may bid, and the next three values are 0.
1. `close`: when requests stop. A bid accepted in the last 15 minutes before it moves it to 15
   minutes after that bid, never past `participate_since`.
1. `base_close`: four hours before `participate_since`.
1. `participate_since`: as in `get_times`. Use `min(close, participate_since)`: a change of the
   election config can move `participate_since` below `close`.

**After the close**, nothing lands. Every `request_loan_v2` for the round, a new bid and a revision of
a standing request alike, is refused with exit code 201 and bounced, and the standing request stays as
it was. Send every `request_loan_v2` with bounce = true: a refused request's value comes back only by
bounce. A borrower cannot shrink its loan after the close. If withdrawals make a loan too large for
what is left, decide lends it what is left, if that is at least the minimum loan (the tail fill), with
no message from the borrower.

**Before the close**, a revision replaces the standing request. It may change the loan and the cap in
any direction, and may keep or raise the seat fee rate, never lower it: it is refused with exit code 201
when `seat_fee × old_loan_amount` is below `old_seat_fee × loan_amount`. A borrower that changes its loan
keeps its rate by rounding the new seat fee up: `ceil(old seat_fee × loan_amount / old loan_amount)`.
Rounding down is a rate cut. A revision is priced at the current reward share, borrower fee rate and pool floor
rate, and checked against the minimum seat rate, like a new bid. A raised `min_request_stake` (the
minimum loan) or a lowered stake ceiling (a lowered `min_request_stake` or config 17), a raised config 17
`max_stake_factor` or `min_stake`, or a higher punishment for the same stake (config 40) can make a
revision fail the checks.

**In the last 15 minutes before the close**, a revision must raise its rate by at least 1 GRAM per million
GRAM of loan, whatever else it changes, or it is refused with exit code 201. A change at the same rate is
refused too. In nanoGRAM and whole numbers, the lowest seat fee that is accepted is

```
ceil((old_seat_fee × 10^9 × loan_amount + 1000 × loan_amount × old_loan_amount) / (10^9 × old_loan_amount))
```

The rule applies when the transaction's time is at or after `close - 900`, so a revision sent just before
that can land in it. After the first bid there, the close is never more than 15 minutes away, and every
later revision falls under the rule.

**In the last window**, the last 15 minutes before `participate_since`, a revision may also not lower
`loan_amount` (exit code 201), because nobody has time to answer it.

**What a bid pays.** A new bid pays the request fee, index 0 of `get_treasury_fees`. A revision does not pay
it again. It pays

```
revision fee = gas part + ceil((request fee - gas part) × seconds added to the close / 900)
```

where the gas part is the price of 300,000 basechain gas, 0.02 GRAM at the prices of December 2026. A
revision before the last 15 minutes adds no seconds. One in them adds `min(now + 900, participate_since)`
less the close it found, between 0 and 899 seconds, so a revision always pays less than the request fee.
Everything else you attach is added to your collateral, and comes back with it.

- Attach at least 1.5 times the gas part (0.03 GRAM), because the attached value also limits the gas a
  revision may use. The request fee is always enough, and is the simple choice when unsure.
- A revision that attaches less than the revision fee pays the rest out of its collateral, and is refused
  with exit code 102 if the collateral then falls short.
- Attaching the whole request fee every time adds about 0.71 GRAM of collateral per revision. A borrower
  close to the stake ceiling can reach it that way (exit code 109), so keep a few GRAM of room.

These rules hold from the release of `docs/specs/2026-12-26-revision-fee-and-firm-rates.md`. The code
before it takes the whole request fee from every revision, and lets a revision lower its rate until the
last window.

**Order of the checks.** The rate and loan rules above are checked last. A revision that also breaks another
rule gets that rule's code: 114 below the minimum seat rate, 102 or 109 for the collateral and size checks, 106
when the treasury is stopped. So a cut from a rate at the minimum gives 114, not 201.

See also `docs/specs/2026-11-17-soft-close-four-hours.md` and
`docs/specs/2026-12-14-close-ends-revisions-and-halter-min-loan.md`.

## Reading the Pending Take

Call `get_pending_take` of **treasury** with no parameters. It returns two values:

1. `pending_take`: The agreed take (the sum of the loans' pending takes, each at least the loan's pool floor and, since the deposit pricing release, priced from the recently measured rewards) of every participation from `distributing` to `recovering`, less the governance fee that will be taken from it. It is in GRAM nano-units and is zero when no round owes a reward.

1. `deciding`: True while a participation is `distributing`. Deposits are refused (exit code `111`) while it is true.

To quote a deposit of `coins` GRAM (after fees), read `get_treasury_state` and `get_pending_take` in the same block and compute `coins * total_tokens / (total_coins + pending_take)`, rounding down. Quoting with `total_coins` alone overstates the hGRAM received. If `deciding` is true, wait a few seconds and read again instead of sending. The treasury computes the quote and the mint with the same function.

## Reading Participation Data

To read data related to a specific participation, use get method `get_participation` of **treasury** which takes the round start time (in UNIX seconds) as a parameter, and returns these fields:

1. `state`: The state of this participation, one of these:

    - `open` (0): Accepting loan requests.

    - `distributing` (1): Deciding on loans and distributing GRAM coins to validators.

    - `staked` (2): Staked funds in the upcoming validation round.

    - `validating` (3): Validating in the current validation round.

    - `held` (4): Waiting for the hold period to finish.

    - `recovering` (5): In the process of recovering funds from given loans.

    - `ready_to_burn` (6): Settled and its reward is booked, but it keeps holding its bills until every older round has booked its reward too, so deferred unstakes are not paid at a rate that excludes those rewards.

    - `burning` (7): In the process of burning SBTs and sending the relevant GRAM coins to owners.

1. `size`: The number of requests/loans in this participation.

1. `sorted`: A sorted dictionary of loan requests.

1. `requests`: A dictionary of all loan requests.

1. `rejected`: **Internal to the treasury's loan decision, like `accepted` and `accrued`. Do not parse it.** It holds the requests the decision turned down only until `process_loan_requests` refunds them, in the same chain of messages, seconds later. A refunded borrower receives `request_rejected`; to find one borrower's request in any stage, use `get_loan_request`.

1. `accepted`: **Internal to the treasury's loan decision. Do not parse it.** It holds anything only between the messages of one decide chain, and its layout is the decide loop's working state, which changes with the contract (since the auction-floors release it is keyed by room per GRAM and address, not by address). A request that is accepted is found, with its final terms, in `staked` once its stake is sent; read that instead. To find one borrower's request in whichever stage it is, use `get_loan_request`.

1. `accrued`: **Internal to the treasury's loan decision, like `accepted`. Do not parse it.** It holds the decided loans, with their accrued amounts, only until `process_loan_requests` sends their stakes, a chain of messages that follows the decision within seconds. Read `staked` instead, or `get_loan_request` for one borrower.

1. `staked`: A dictionary of all given loans.

1. `recovering`: A dictionary of all loans waiting to be recovered.

1. `total_staked`: Total GRAM coins staked in this participation.

1. `total_recovered`: Total GRAM coins currently recovered.

1. `current_vset_hash`: The hash of participation in the current validation round.

1. `stake_held_for`: The duration to hold stake for this participation.

1. `stake_held_until`: The time to keep stake before trying to recover funds. **While the round is `open`, this slot holds the auction's stored close instead** (0 for not extended). Read the close with `get_auction_close`.

The records of the `participations` dictionary in `get_treasury_state` (index 7) end with `pending_take` (coins), and since the deposit pricing release, a tail after it: `rate_p` (uint24, the pricing rate fixed when the round opened for lending), then `weight_w` and `gain_g` (coins, the weighted lent amount and the pool's gain of the measured loans recovered so far). A record stored before the release has no tail, and a reader must treat it as 0, 0, 0 and accept the longer records. A second tail follows it, `reference_yield` (uint64, nanoGRAM of elector reward per GRAM of stake: the best yield among the round's elected loans whose answers have parked, read by the batch settlement of parked answers). A record stored before it has no second tail and reads 0; a reader must accept the records that carry it.

## Calculating Exchange Rate of hGRAM in GRAM

Call get method `get_treasury_state` on **treasury** and then divide `total_coins` by `total_tokens`. Check [example implementation](https://github.com/HipoFinance/sdk-example/blob/c165c95350b7df19b30f42e037d882cec2d4b865/src/Model.ts#L290).

Both totals include the protocol's dead shares (unowned tokens and their backing coins). This is intentional: the exchange rate is defined over all shares, dead or not, so do not subtract them when computing it.

## Asking for the Rate from a Contract

A contract cannot call get methods, but it can ask **treasury** for the exchange rate with a message. The schemas are in `contracts/schema.tlb`:

    provide_current_quote#ad83913f
        query_id:uint64
        custom_payload:(Maybe ^Cell)
            = InternalMsgBody;

    take_current_quote#0a420458
        query_id:uint64
        quote_numerator:uint128
        quote_denominator:uint128
        custom_payload:(Maybe ^Cell)
            = InternalMsgBody;

Anyone may send `provide_current_quote`. An attached value of 0.05 GRAM is enough. The treasury answers the sender with `take_current_quote`, non-bounceable, carrying the rest of the value and the same `query_id` and `custom_payload`. `quote_numerator` is `total_coins` and `quote_denominator` is `total_tokens`. Accept the answer only from the treasury's address.

**This is the unstake rate.** `tokens * quote_numerator / quote_denominator`, rounded down, is what `tokens` hGRAM are worth now, so use it to unstake or to value hGRAM.

**It is not the deposit price.** While a round owes its reward, a deposit mints slightly fewer tokens than `coins * quote_denominator / quote_numerator`, because its price also counts `pending_take` (see *Deposit and Stake* above). The gap is usually below 0.1%, and it is zero when no round owes a reward. A contract that deposits must not require the quoted amount. It should use the amount of hGRAM it receives.

The answer also does not say whether deposits are open. A deposit is refused with exit code `111` while a round's loans are being decided, so a contract that deposits must handle the bounce.

## Calculating APY of hGRAM

The GRAM rewards paid to validators change in each round of validation, because of different runtime conditions, like for example, the number of transactions in that round. As a result, APY is only an estimate.

To calculate it, use the `current_rate`, `previous_rate` and `window_duration` fields returned from the `get_treasury_state` method:

```
growth = current_rate / previous_rate
apy    = growth ^ (365 * 24 * 60 * 60 / window_duration) - 1
```

All three come from the same call, so the whole calculation needs one get method and one snapshot of state.

Use `window_duration` rather than a round length worked out from `get_times`. The two never agree — the window is about two rounds long — and they diverge further exactly when liquidity falls: the rate pair only moves when the treasury releases a settled round, so if only every other round is lent into, the growth per window holds while a round length does not. Annualising by a round length would report roughly double the truth, and would keep reporting an unchanged APY for a pool whose true rate of growth had halved. `window_duration` is the span those two rates actually describe, so it stays correct in every case and needs no adjustment if the network's round length changes.

**Why the window is two observations wide.** The treasury lends through two interleaved chains of rounds, and `rounds_imbalance` lets one chain lend more than the other, so the reward booked per observation alternates. A window one observation wide inherits that alternation and sawtooths every round. Two observations always cover one of each, so the published figure is level. A consequence worth knowing: the pair is published when a settled round is *released*, which can be a round or so after it settles if an older round is still owed its reward — so the figure is deliberately a little behind, and `last_settled_round` tells you how far.

Here is an [example implementation](https://github.com/HipoFinance/sdk-example/blob/c165c95350b7df19b30f42e037d882cec2d4b865/src/Model.ts#L304), written before any of these fields existed and still using `get_times`.

## Explorer Actions

Explorers and indexers that classify transaction traces into high-level actions can use
the trace patterns below to display Hipo operations as single actions instead of raw
message chains. Op-codes are in `contracts/imports/constants.fc`, and message layouts are
whatever the FunC sources read and write (`contracts/schema.tlb` mirrors them for readers, and
has been wrong before). The contribution plan for specific explorers is in
`docs/specs/2026-08-04-explorer-actions.md`.

Four rules that a classifier gets wrong easily, each learned from a real defect:

1. **Show both sides.** Every stake and unstake exchanges GRAM for hGRAM or back. An
   action shape that carries only one currency hides the other, so the second amount needs
   somewhere to live — a companion mint/burn action is the shape that works today. The
   figures are in the proxied messages, never in the attached value: `proxy_tokens_minted`
   and `tokens_minted` carry both `coins` (GRAM) and `tokens` (hGRAM),
   `proxy_reserve_tokens` carries the hGRAM being unstaked, and `withdrawal_notification`
   carries both. In particular `deposit_coins.coins` is **zero** when the depositor means
   "stake everything after fees"; only the treasury resolves it.
2. **Read the owner out of the message, not off the envelope.** `unstake_all` makes the
   wallet send `unstake_tokens` to *itself*, so the burn's sender is the jetton wallet, not
   the holder. Every proxied message names the real owner; use that.
3. **Anchor on an address only Hipo can send from.** These op-codes are public and they
   name the holder they credit, so a classifier that acts on one without checking the
   sender can be made to report hGRAM moving in or out of a stranger's wallet. Anchor on
   the treasury where possible — its address never changes — and on the parent for the
   messages only the jetton master may send. Check what each contract itself checks:
   `reserve_tokens` and `deposit_coins` accept anyone by design, and `reserve_tokens` really
   is sent straight to the treasury by ordinary wallets on mainnet. The treasury answers such
   a stranger with `proxy_rollback_unstake` sent **back to that stranger**, naming whatever
   owner their message named, so "sent by the treasury" proves nothing there. A
   `proxy_rollback_unstake` that lands **at the parent** is genuine: the treasury only sends
   one there for an unstake the parent started. `proxy_reserve_tokens` is accepted by the
   parent only from the owner's own wallet, and `proxy_tokens_minted` and
   `proxy_rollback_unstake` only from the treasury.
4. **List the owner as an account of the action.** Most of an unstake runs on Hipo's own
   contracts, so the owner often has no transaction in the part of the trace an action is
   built from. A wallet's signing preview and an account's history keep only the actions
   that list the account, so without it the owner's own view loses the action: an
   unstake-all by the comment `w` previewed as a bare 0.05 GRAM transfer.

- **Comment flows**: the treasury also accepts a plain GRAM transfer whose body is a text
  comment — `d` deposits (equivalent to `deposit_coins` with `coins` = 0) and `w` unstakes
  the sender's whole balance (`send_unstake_all#45baeda9`). Case is ignored. This is the
  method recommended to wallets that cannot attach a custom payload, multisigs above all,
  so it carries real deposits; a classifier keyed only on the `deposit_coins` op-code
  misses them and shows a bare GRAM transfer. Everything below the treasury is identical
  to the corresponding flow.

- **Stake**: `deposit_coins#3d3761a6` → treasury → `proxy_tokens_minted#5be57626`
  → parent → `tokens_minted#5445efee` → wallet → `transfer_notification#7362d09c` → owner.
  Display the deposited GRAM and the minted hGRAM amount from `tokens_minted`.

- **Stake (refused)**: while a round's loans are being decided, `deposit_coins` throws exit
  code 111 and, when sent bounceable, bounces with its value to the sender. No tokens are minted. A bounced deposit is
  not a stake.

- **Unstake (instant)**: `unstake_tokens#595f07bc` (the TEP-74 `burn` op-code) → wallet →
  `proxy_reserve_tokens#688b0213` → parent → `reserve_tokens#386a358b` → treasury →
  `proxy_tokens_burned#4476fde0` → parent → `tokens_burned#5b512e25` → wallet →
  `withdrawal_notification#f0fa223b` → owner, with the withdrawn GRAM attached to the last
  two messages. Classifiers that already recognize TEP-74 burns should upgrade this trace
  to an unstake action rather than showing a plain jetton burn.

- **Unstake (deferred)**: same head through `reserve_tokens`, then `mint_bill` →
  `assign_bill` → `ownership_assigned`. Display as an unstake request; payout happens when
  the round is finalized: `burn_bill` → `bill_burned` → `burn_tokens#7cffe1ee` → treasury
  → `proxy_tokens_burned` → `tokens_burned` → `withdrawal_notification` with the GRAM
  attached.

- **Unstake postponed**: at round end `burn_tokens#7cffe1ee` may find the treasury short of
  liquid GRAM while a later round is still open. It then mints a fresh bill against that
  round — `mint_bill#4b2d7871` → `assign_bill#3275dfc2` → `ownership_assigned` — instead of
  paying out. The unstake is still pending, now against a different bill, so a classifier
  that pairs a request with its completion through the bill address has to follow the
  hand-over or the two halves stop matching. Displaying nothing here makes the unstake
  disappear between the round that could not pay and the one that finally does.

- **Unstake rollback**: `proxy_rollback_unstake#32b67194` → `rollback_unstake#1b77fd1a`
  appears when an unstake cannot be served; it restores the tokens and must not be
  classified as a withdrawal. It arises in two places: from `reserve_tokens`, when an
  instant-mode unstake cannot be paid right away, and at the tail of a deferred unstake's
  burn trace, when `burn_tokens` finds the treasury short of GRAM and either no later round
  is left to postpone the bill to, or the bill no longer carries enough gas money for one
  more postponement (since the release of 2026-12-31). In the second case a `burn_bill` → `bill_burned` →
  `burn_tokens#7cffe1ee` trace ends in a rollback instead of a `withdrawal_notification`,
  so an earlier unstake request in that trace stays outstanding rather than completing.

- **Borrower flows**: `request_loan_v2#77d54089` (borrower → treasury, the bid below), and at round end
  `recover_stake_result#0fca4c86` → treasury → `loan_result#faaa8366` (borrower's stake
  plus reward share), `take_borrower_fee#5e2d81f4` (the borrower fee, to the burner),
  `take_seat_fee#6ccb6f09` (the seat fee, to `seat_fee_recipient`) and `take_profit` (governance fee).

  > **Recovery (from the release that adds the put-back and the batch).** The loan's answer is no longer
  > settled the moment it arrives. `loan_result`, the burn, the seat fee and `log_repayment` now arrive at
  > the **batch**, a chain of `settle_parked_loans` messages the treasury sends itself once the round's
  > last loan has answered. That is normally minutes after the elector's answer, and when the round's last
  > loan is back, not when your own is. Then:
  >
  > - **`recover_stake_result` has a trailing `elector_value:Coins`** from loans of the new code, which
  >   every round after the upgrade uses: the elector's answer less the value the loan sent, never below 0
  >   (0 for an error answer, a bounce or a `new_stake` answer). A loan of an older code ends at
  >   `round_since`. The op is unchanged, so read the field while bits remain, and tell the explorer actions
  >   parser if it reads the message strictly.
  > - **A "not yet" answer is put back.** A `recover_stake_result` with `ok` false that carries less than
  >   the loan's principal (`loan_amount + accrue_amount`) books nothing. The treasury sends the whole
  >   value back to the loan as a plain `top_up#5372158c` (non-bounceable), the request returns to
  >   `staked`, and the round stays `recovering`. There is no `loan_result`, burn, seat fee, `take_profit`
  >   or log for it. The halter or governor asks again with `retry_recover_stakes`, which must carry
  >   `get_retry_recover_stakes_fee(round_since)` or is refused with exit 101. Do not classify it as a
  >   repayment or a loss.
  > - **`settle_lost_loans#104784e7 query_id:uint64 round_since:uint32`**, governor only, round `recovering`:
  >   gives up waiting. The round's `stake_held_until` becomes 1 (get it from `get_participation`; 1 means
  >   given up), and every loan still in `staked` is asked once more. In a given-up round a no-credit answer
  >   settles as a loss, with a `deficit` log.
  > - **`settle_parked_loans#f19f5d93 query_id:uint64 round_since:uint32 cursor:uint256`** is the
  >   treasury's own message (refused from anyone else). It is the batch's chain: it settles loans in address
  >   order from the cursor, against the reference yield that the round's record holds. Each message ends with one `take_profit` to the governor, carrying the
  >   governance fees of the loans it settled and, when no seat fee recipient is set, their seat fees. A
  >   classifier that pairs a `take_profit` with one `recover_stake_result` must pair it with the batch
  >   message instead.
  > - **`retry_settle_parked#4b95cf73 query_id:uint64 round_since:uint32`**, halter or governor: restarts a
  >   stopped batch from the lowest address. It is refused unless the round is `recovering`, no answer is outstanding
  >   and some answer is parked. While answers are parked they sit in the round's `accrued` dictionary
  >   (borrower address to `incoming:Coins elector_value:Coins`), which is a raw reference in
  >   `get_participation` and was always empty before; the request stays in `recovering`.
  > - **A fine is charged to the borrower.** A loan whose elector reward fell clearly short of the round's
  >   best yield per coin of stake, by more than 2 GRAM plus 1 GRAM per million staked, pays the gap, at most
  >   one network fine (config 40), out of its collateral. The pool's take and the burn stay what they would
  >   have been without the fine, so `loan_result` is lower by the charge. A round with one elected loan, or
  >   where every loan earned alike, settles as before.
  > - **The request fee rises.** `gas::recover_stake_result` rises from 66,000 to 100,000 gas for a park and
  >   its share of the batch, so `request_loan_fee` (and `get_treasury_fees`) rises by 34,000 gas, at most
  >   about 14 mGRAM at 400 nanoGRAM per gas. Read it live, as before.
  >
  > See `docs/specs/2026-12-16-recovery-retry-and-governance-guards.md`.

  > **The seat fee auction (from the release that adds `request_loan_v2`).** Borrowers now compete on
  > the seat fee they offer Hipo. The bid message is `request_loan_v2#77d54089`:
  >
  > ```
  > request_loan_v2#77d54089 query_id:uint64 round_since:uint32 loan_amount:Coins
  >   seat_fee:Coins max_stake:Coins new_stake_msg:^Cell = InternalMsgBody;
  > ```
  >
  > - **Ranking.** Bids rank by `seat_fee / loan_amount`, highest first, then the smaller loan, then the
  >   lower address. Two rates closer than 2^-48 per nanoGRAM tie. A rate of 1/256 per GRAM or more is
  >   refused with exit code 109 (`invalid_parameters`), for normal bids and shrinks alike.
  > - **Minimum.** A normal bid below `min_seat_rate` (`get_treasury_state` index 33) times the loan is
  >   refused with exit code **114** (`seat_fee_too_low`). Exit 112 is no longer thrown.
  > - **The old bid is refused.** `request_loan#36335da9` gets exit code 107 (`invalid_op`) and, sent
  >   bounceable, its collateral bounces. `set_seat_fee` and `set_auction_floors` are refused the same
  >   way. Send `request_loan_v2` bounceable: a refused non-bounceable bid leaves its collateral in the
  >   treasury.
  > - **What you pay.** The seat fee you bid, on the loan you asked for. (Until the share-only top-up
  >   release it was scaled with your top-up, to `seat_fee × (loan_amount + accrue_amount) / loan_amount`.)
  >   It is charged at recovery after the pool and the burn, out of what would be returned to you, and
  >   also when the elector rejects your stake.
  > - **What the pool gets.** The pool floor (the pool's take of the higher of the last two measured rates on the loan, rounded up; index 34 is its rate) or its share of the reward, whichever is larger. It no longer depends on your bid. One exception since the measured floor: an elected loan whose elector reward fell short of the round's best by no more than one network fine pays its share of the charged reward, at least nine tenths of the floor, so the floor never keeps a loan that earned the network's yield from being measured. Only such an answer moves the measured rates.
  > - **Collateral sizing.** Collateral (value less the request fee, and for a revision the old collateral plus
  >   the value less the revision fee, see *Reading the Auction Close*) must cover
  >   `pool floor + burn floor + seat_fee + max punishment(loan + collateral)`, or the bid is refused with
  >   exit code 102. That collateral is enough for any top-up too, since the top-up adds no floor or seat fee
  >   (see the loan size limits note below). After the decide step `get_loan_request` returns the pool floor
  >   and seat fee as stored (its third and tenth values): as bid, or scaled down for a tail fill.
  > - **Upgrade day.** The upgrade refunds every standing bid (the collateral, not the request fee) and
  >   removes the open participation. Bid again with `request_loan_v2`. The minimum seat rate changes
  >   only in the fee-change window, and the pool floor rate (index 34) moves when a round settles, so a bid
  >   prepared for the next round should read indices 33 and 34 just before it is sent.
  >
  > **Loan size limits, share-only top-up and deposit pricing (one treasury release; the message does not
  > change).** What a bid must satisfy and what it gets:
  >
  > - **Minimum loan.** `loan_amount ≥ min_request_stake × 10^9` (`get_treasury_state` index 29, whole
  >   GRAM), or the bid is refused with exit code 102. The old check on loan + collateral is gone.
  > - **Stake ceiling.** `loan_amount + collateral ≤ T`, or the bid is refused with exit code 109, where
  >   `T = min(floor(L_min × 10^9 × max_stake_factor / 65536), max_stake, maximum stake × 10^9)` with config 17 and
  >   the stored maximum stake (index 30, 0 for none; the first term is 4.5 × `L_min` on mainnet). Read config 17 and
  >   indices 29 and 30 just before sending, since the governor can move them.
  > - **Signed `max_factor`.** The `max_factor` in your stake message (the `new_stake_msg`) must be at
  >   least config 17's, or the bid is refused with exit code 109. The elector would otherwise elect only
  >   part of the stake. Sign the network's own value.
  > - **Your cap.** A non-zero `max_stake` below `T` is raised to `T`, and `get_loan_request` returns the
  >   raised value. 0 is still no cap of your own. Index 30 is the stored maximum stake, one term of `T`.
  > - **Top-up is share-only.** The leftover of a round is still shared among the winners, each up to its
  >   room: the smaller of its cap, `T` and the loan itself (a top-up is at most `loan_amount`). The top-up
  >   owes no pool floor and no seat fee, only the pool's share of the reward it earns, so the collateral
  >   that covers your loan covers any top-up and `get_loan_request`'s third and tenth values stay as bid.
  >   Only once config 40 has a proportional fine part, or the governor sets an assumed fine
  >   (`get_treasury_state` index 38), does the top-up need collateral that covers the fine on the larger
  >   stake, and then you get your whole room or none.
  > - **Tail fill.** Bids are lent whole in rank order while they fit. The first bid that no longer fits
  >   is lent what is left of the round, if that is at least `L_min` (and the stake is one the elector
  >   takes). Its pool floor is scaled to `ceil(m × lent / loan_amount)` and its seat fee to
  >   `floor(F × lent / loan_amount)`, so you never pay more than your bid rate. Expect a loan smaller than
  >   you asked for, never smaller than `L_min`. A round has at most one tail fill.
  > - **Nothing lands after the close.** From the close until `participate_since`, every
  >   `request_loan_v2`, a new bid or a revision, is refused with exit code 201, so a borrower can no
  >   longer shrink after the close (the tail fill above lends a loan that late withdrawals made too
  >   large). What a revision may change before the close is in *Reading the Auction Close*.
  > - **The governor sets both limits.** `set_loan_limits#acf67f28 query_id:uint64
  >   min_loan:uint32 max_stake_limit:uint32` (whole GRAM) sets indices 29 and 30 together and replaces
  >   `set_min_loan#62215c27` and `set_auction_floors_v2#233420ab`, which the treasury now refuses (exit code 107). The halter is refused with exit code 103. The minimum must be above 0, a
  >   non-zero maximum at least 1.1 times the minimum, and the resulting ceiling at least config 17's
  >   `min_stake` plus 1 GRAM (exit code 109 otherwise). A change of either limit is refused with exit code 113
  >   from the close until the next round starts. A bid or revision below the new minimum or above the new ceiling is
  >   refused with exit code 102 or 109, and a standing request stays: above a lowered ceiling it is lent at
  >   its own size with no top-up. Read indices 29 and 30 just before sending a bid.
  > - **Deposit price.** `get_pending_take` still returns what a deposit is priced with, but the take of a
  >   loan is now the larger of its pool floor and a rate from the last two settled rounds plus a margin
  >   (indices 35 to 37), fixed when the round opens for lending. Quote a deposit exactly as before.
  >
  > See `docs/specs/2026-12-12-loan-size-limits.md`, `docs/specs/2026-12-16-recovery-retry-and-governance-guards.md`,
  > `docs/specs/2026-12-12-leftover-top-up-share-only.md` and `docs/specs/2026-12-12-deposit-price-from-recent-rewards.md`.
  >
  > The rest of the notes below describe the releases before it. Read `min_payment` in them as the pool
  > floor, and the flat seat fee as the bid. See `docs/specs/2026-12-09-seat-fee-auction.md`.

  > **Seat fee (from the release that adds `set_seat_fee`, replaced by the seat fee auction).** A bid **states** the seat fee it
  > agrees to, in an optional `seat_fee:Coins` after `max_stake` (absent reads as 0). It must equal
  > the fee the request will store: `get_treasury_state` index 31 for a new bid or a revision before
  > the close, and the request's own snapshot (`get_loan_request`'s tenth value, from the seat fee
  > release on) for a shrink-only revision after
  > the close. Any other value, a missing field included once the fee is above 0, is refused with
  > **exit code 112** ("seat fee mismatch") and the collateral bounces. The code shows in the
  > treasury's transaction (its compute phase), not in the bounce body. Send `request_loan`
  > bounceable: a refused non-bounceable bid leaves its collateral in the treasury. Send the field
  > only when the expected fee is not 0, which works on the code before this release, on this one and
  > after a rollback. The governor changes the fee only while no normal bid can land for the round
  > open for bids (after its close, or after participate_since when it has no bids), so a fee change
  > never bounces a bid in flight; a bid prepared for the next round should re-read index 31 just
  > before it is sent. A bid's collateral must also cover the fee: `request_loan` requires
  > `min_payment + burn floor + seat_fee + max punishment` and otherwise refuses with exit 102. The
  > fee is charged once per staked loan at recovery, after the pool's take and the burn, out of what
  > would be returned to you, never more than you stated, and also when the elector rejects your
  > stake. A losing bid pays nothing. `loan_result` is smaller by the fee; the repayment log's
  > borrower share is the amount after it, so a decoder that rebuilds `incoming_ton` from the log
  > alone must add the `take_seat_fee` value. See `docs/specs/2026-12-01-seat-fee.md` and
  > `docs/specs/2026-12-02-explicit-seat-fee.md`.

  > **Breaking change for borrowers.** `borrower_reward_share` has been **removed from
  > `request_loan`**. It is set by the protocol for every loan — read it from
  > `get_treasury_state` — and snapshotted into each request, so a later `set_reward_share`
  > cannot reprice a loan already committed. A request in the old format carries 16 bits of share
  > before its ref, which the parse rejects for almost every share value (512 of 65,536 parse since
  > the optional seat fee field); the message is bounceable, so the collateral comes
  > back and nothing is lost, but the request does not land and the borrower misses the round.
  >
  > The bid is now one number: `min_payment`. The pool receives
  > `max(min_payment, reward × (65535 − reward_share) / 65535)`, so a bid at `min_payment` 0 still
  > pays the pool its full contractual share, and anything above the clamp is the borrower
  > competing for rank. See `docs/specs/2026-09-19-protocol-set-reward-share.md`.

  > **Replaced by the share-only top-up (loan size limits release): a top-up no longer scales `min_payment`.
  > Read the note below as history.**
  >
  > **Since 2026-09-26 (announced 2026-09-23): `min_payment` is priced per GRAM staked.** When a round's leftover accrues to a loan, its `min_payment` is scaled to
  > `min_payment × (loan_amount + accrue_amount) / loan_amount` — the rate you bid, applied to
  > everything your loan stakes. Price `min_payment / loan_amount` as the rate you are willing to pay
  > on your whole stake, not on the loan you request. The loan log's `min_payment` is the scaled
  > amount. If what you owe exceeds the round's reward, the difference comes out of your collateral;
  > the pool collects at most the reward plus your collateral. No message, field or getter changes.
  > See `docs/specs/2026-09-22-price-accrual-at-bid-rate.md`.
  >
  > Price for the elector's cap: it pays nothing on stake above `max_factor` times the smallest
  > elected stake, but the scaling charges your rate on everything the treasury lends you. A loan
  > accepted alone takes the whole pool; if the pool is larger than the cap, a `min_payment` at the
  > pool's contractual share then binds on stake that earns nothing. Since 2026-09-26, set
  > `max_stake` (below) to the cap instead; without it, keep the rate below `cap / pool` of
  > break-even while the pool is larger than the cap.
  >
  > **Breaking, since 2026-09-26 (treasury code `54d84afc…`): `request_loan` requires
  > `max_stake:Coins` right after `min_payment`.** It is the most your loan will stake in
  > total: loan + accrue + collateral, where collateral is everything you send less the request fee,
  > so any stake of your own is included. Your accrual stops there, so you are never lent stake the
  > elector will not pay on, and you can price on the loan you request again. Set it to the cap you
  > expect the elector to apply to your validator, or 0 for no cap. A cap below `loan_amount` +
  > collateral is refused and bounced. What a capped loan does not take stays in the treasury, not
  > with the other borrowers. `get_loan_request` returns it as a ninth value.
  >
  > A body without the field is refused and the collateral bounced. The reference borrower,
  > `HipoFinance/borrower` v2.1.1 and later, sends it and takes the cap as `borrow.max_stake`. See
  > `docs/specs/2026-09-26-request-stake-cap.md`.

  > **Auction floors and forced accrual (from the release that adds `set_auction_floors`).** The
  > message does not change, but three things about a bid do:
  >
  > - **Floors.** `request_loan` refuses, and bounces with the collateral, a bid whose efficiency is
  >   below `min_efficiency` (exit code 109) or whose `loan_amount` + collateral is below
  >   `min_request_stake` (exit code 102). Read both from `get_treasury_state` before sending; 0 means
  >   off. (Replaced by the loan size limits above: the minimum now applies to the loan alone.)
  > - **Cap floor.** (Retired; a non-zero `max_stake` below `T` is now raised to `T`.) A non-zero
  >   `max_stake` below `stake_cap_floor` was raised to it, and the raised value is what
  >   `get_loan_request` returns. The floor sits a little under the elector's
  >   per-validator limit, so a cap still keeps you clear of stake that earns nothing, but it can no
  >   longer be set so low that the leftover is left unlent.
  > - **The leftover goes where there is room.** What a capped loan cannot take no longer stays in the
  >   treasury: it is shared among the other accepted loans in proportion to their loans, each up to
  >   its own cap, at each loan's own rate. An uncapped loan (`max_stake` 0) may therefore be lent more
  >   than its proportional share, up to everything the capped loans left. Set `max_stake` if you do
  >   not want that. While no cap binds, the shares are exactly proportional, as before.
  >
  > See `docs/specs/2026-09-28-auction-floors-and-forced-accrual.md`.

- **Round lifecycle**: three ops reach the treasury only as **external** messages, each carrying
  `round_since`, the start of the round it concerns:
  - `participate_in_election#574a297b` closes bidding. It is followed by `decide_loan_requests` and
    `process_loan_requests`, which the treasury sends to itself as many times as the round's loans
    need. Each loan then goes out as `proxy_new_stake#089cd4d0` → loan → `new_stake` → elector, and
    each losing request is refunded with `request_rejected#cd0f2116`.
  - `vset_changed#2f0b5b3b` arrives **twice** per validator-set change: once for the round that has
    just begun, and once for the round before it, whose validators have just stopped and whose
    stakes are now held. The message is the same; only `round_since` differs. The new round started
    moments before the message, the old one a whole round earlier.
  - `finish_participation#23274435` starts recovery: `recover_stakes` (again sent to itself as often
    as needed) → `proxy_recover_stake#407cb243` → each loan → elector. Each loan's
    `recover_stake_result` is put back, or parked and settled in the batch, as in *Borrower flows* above. Once every loan is settled, the
    treasury burns the round's bills: `burn_all#639d400a` → collection → one `burn_bill` (which
    tongo decodes as the TEP-85 `sbt_revoke`) → bill → `bill_burned` per bill, then
    `last_bill_burned#c6d8b51f` → treasury. The bills'
    settlements hang off those messages as described in *Unstake (deferred)*.

- **Logs**: the amounts of the loan and round flows are not in their messages: `loan_result`,
  `take_borrower_fee`, `take_seat_fee` and `take_profit` carry only a query id (the seat fee's amount is
  the message value). They are in external-out messages
  the treasury writes with `emit_log` (`contracts/imports/utils.fc`). The **topic is the 256-bit
  external destination address**, and the body starts at `round_since` with no op-code, so a
  decoder that keys external-out messages on a body op-code reads `round_since` as one. Read the
  topic from the destination and the body by the topic:

  | Topic | Written | Body after `round_since:uint32` |
  |---|---|---|
  | 1 `loan` | in `process_loan_requests`, right after each loan's `proxy_new_stake` | `min_payment:Coins borrower_reward_share:uint16 loan_amount:Coins accrue_amount:Coins stake_amount:Coins borrower_fee:uint16 borrower:MsgAddress` |
  | 2 `repayment` | in each `recover_stake_result` that settles a loan at once, and in each `settle_parked_loans` for every loan it settles | `repayment_amount:Coins loan_amount:Coins accrue_amount:Coins stakers_share:Coins governor_share:Coins borrower_share:Coins burn_share:Coins borrower:MsgAddress` |
  | 3 `finish` | in `last_bill_burned` | `total_staked:Coins total_recovered:Coins total_coins:Coins total_tokens:Coins` |
  | 4 `failed_burning_tokens` | in `burn_tokens`, when an unstake bill can be neither paid nor postponed and is rolled back; skipped when the treasury has no free coins to pay for it | `total_coins:Coins total_tokens:Coins coins:Coins tokens:Coins owner:MsgAddress` |
  | 5 `deficit` | beside a `repayment` whose collateral did not cover the loss | `loan_amount:Coins accrue_amount:Coins incoming_ton:Coins shortfall:Coins deficit:Coins borrower:MsgAddress` |

  Two rules for reading them. **A log is the treasury's only if the treasury's own transaction
  wrote it**: a topic is just an address, and any contract can write an external-out message to
  it. And **a `loan` log belongs to the `proxy_new_stake` sent just before it**, one logical time
  earlier in the same transaction; that is the only way to pair a loan contract with its borrower,
  since the message names neither the borrower nor the amounts. Before the 2026-09-05 release,
  `loan` had an 8-bit share out of 255 and no `borrower_fee`, and `repayment` had no `burn_share`.
  Tell the eras apart by when the log was written, against the upgrade transaction at 2026-09-05
  17:29:33 UTC (unix 1788629373), not by which layout reads the body exactly: some old bodies fit
  the new layout exactly too (8 of 542 real logs) and read as nonsense.

## Calculating Remaining Time Until Withdrawal

You have to first find the `current_round_since` by calling the `get_times` method. Then you have to send it to the `get_participation` method. It will return `stake_held_until` which is the time after which the validation round will be finalized. Here is the [full implementation in Hipo's webapp](https://github.com/HipoFinance/webapp/blob/a11a575fe231def9015ff480e1b7959c893121e2/src/Model.ts#L420).
