# Changelog

What changed in the Hipo contracts, newest first. The spine is **mainnet releases**, because for a
contract that is what actually changes anything: code that has not been deployed has changed nothing
for a staker, a borrower or an integrator.

Each release names the deployed treasury code hash, so you can check what an address is running with
`scripts/showCodeHashes.ts` and compare. Two other files carry the depth this one deliberately does
not repeat:

- [`docs/specs/`](docs/specs) — why a change was made, and which alternatives were rejected.
- [`scripts/upgrade_treasury.md`](scripts/upgrade_treasury.md) — how each upgrade was deployed, its
  migrator, and what was checked before and after.
- [`docs/deployments.md`](docs/deployments.md) — the log of every mainnet deployment: time, commit,
  transaction and code hash.

This file starts at **2026-07-16**. Earlier history is in the git log.

---

## 2026-12-31: a postponed unstake never runs out of gas

**Treasury code** `5eb93420bffe3308b22e6fa0cd8057b3ff97cb62607fd49e4a21775ce6cfff35`, deployed 2026-12-31 11:56:53
UTC, source verified · No migrator · Spec
[`2026-12-29-postponed-unstake-fee-and-round-limit.md`](docs/specs/2026-12-29-postponed-unstake-fee-and-round-limit.md)

- **A deferred unstake is postponed only when its bill can pay for it.** When the treasury is short of coins as a bill
  burns, the unstake moves to a later round as a new bill, on the gas money the old one has left. A bill with the
  wallet's minimum fee could be postponed twice, ran out at its third burn, and stopped the payouts of every bill
  behind it until the governor repaired the round. Now a bill that cannot pay for one more postponement and its payout
  ends there: the owner gets the hGRAM back and can unstake again. No coins could leave the treasury through the
  fault, and in the 34 days before 2026-12-29 no unstake was postponed.
- **The minimum fee still pays for one postponement**, so a large unstake can wait one more round as before. A bill
  that carries more can be postponed more often.
- **An empty treasury skips the log of a give-back.** The treasury's own coins pay for it, and failing there would
  have lost the tokens.
- **For integrators:** no message changed shape. An unstake can now also end in a rollback while a later round is left.
- `gas::burn_tokens_cost` (25,000) records what `burn_tokens` can use. The limit of 8 rounds stays and has a test now.
- Declined: paying the postponement from the treasury, which spends its storage reserve; a higher minimum fee in the
  wallet; a counter in every bill; a lower limit of rounds. Left open: a large rise of gas prices, or many months,
  between a postponement and the next burn.

## 2026-12-30: a revision pays its own cost, and rates only go up

**Treasury code** `ae42bacdc9084e3522f7c41f8f27979dec550f1d47c3f861bd581f00724a5445`, deployed 2026-12-30 16:56:22
UTC, source verified · No migrator · Counts from the bidding for round 1798721288 · Spec
[`2026-12-26-revision-fee-and-firm-rates.md`](docs/specs/2026-12-26-revision-fee-and-firm-rates.md)

- **A borrower pays the request fee once.** Every change of a standing bid paid it again, up to 142 GRAM in one
  round, for a loan whose life still happens once. A revision now pays its own gas, about 0.02 GRAM, plus a share
  of the request fee for the seconds it adds to the close. The seconds are charged so that holding the
  auction open alone still costs about 12 GRAM. What else it attaches is added to its collateral.
- **Rates are firm.** A revision may never lower its seat fee rate. In the last 15 minutes before the close it must
  raise it by at least 1 GRAM per million, so whoever extends the auction pays for it if it wins. Both are refused
  with exit 201. The loan may still shrink, except in the last window.
- **`gas::revise_loan` is 300,000**, far above an ordinary revision, because bidders choose the rates, loans and
  addresses that decide how deep the dictionaries are. `MaxGas.spec.ts` builds the deepest book of 100 bids.
- **`gas::request_loan` rises from 70,000 to 81,000**, which adds 0.0007 GRAM to the request fee. The tests now
  measure it with seven other rounds open too, and the worst case there used more than 70,000.
- **Borrower software must be updated first**: one that lowers a rate, or raises it by less than the step near
  the close, gets exit 201.
- Declined: a cheap revision without the charge for seconds, a raise charged to losers, proxy bidding, and a seat
  fee total that may not fall. Accepted: fresh wallets can still extend without raising, at a whole request fee each.

## 2026-12-29: the quote message is documented as the unstake rate

No contract change. `docs/integration.md` now describes `provide_current_quote`, which it never mentioned. The answer is
`total_coins` and `total_tokens`, the unstake rate. A deposit mints slightly fewer tokens while a round owes its reward.
Declined: answering with the deposit price, which would value hGRAM too high for a lender and can fall. Left open: a
separate message for the deposit price, if a contract ever needs one.

## 2026-12-29: files for Anthropic's OSS Scanner, and SECURITY.md

No contract change. [OSS Scanner](https://github.com/anthropics/oss-scanner) scans enrolled open source projects for
vulnerabilities and reports privately. `.oss-scanner/Dockerfile` builds the repo for it, and `.oss-scanner/threat_model.md`
says what to protect and how we rate severity. `SECURITY.md` names the address for private reports. Declined: enrolling the
website, a static site that holds no funds. Open: whether Anthropic accepts the project.

## 2026-12-29: a frozen Librarian cannot be restored (texts and one script)

No contract change. A review ran the Librarian's state at global version 18, mainnet's version. A frozen
Librarian cannot be brought back: TON refuses to send a message whose StateInit holds libraries (version 18),
and refuses a library added by an ordinary account (version 15, code 46). The texts that named those two
repairs are corrected. Its coins last until about November 2027, and an alert fires 90 days before that.

`scripts/proxyWithdrawSurplus.ts` now warns and asks for a `y` when the address is on the masterchain, because
the withdrawal leaves the Librarian 1 GRAM, about 9 days of storage. It does not refuse. Its prompt now says that
the address is the contract to withdraw from (it said the one that receives the surplus). The time limits in
`docs/specs/2026-12-24-loan-messages-non-bounceable.md` are corrected too: a Loan with no coins stops answering
a recovery after about 11 to 15 days, not 19 to 20, and an honest one after about 77 days, not 87.

## 2026-12-26: showState prints code hashes (script only)

No contract change. `scripts/showState.ts` printed each code cell whole, and the loan code is now a
full code cell, not a one-cell library reference, so the output was hard to read. It now prints the
hash of each wallet, collection, bill and loan code. A library code shows as `library <hash>` in yellow,
with the hash of the code the Librarian publishes: that code runs only while the library stays
published, and since global version 15 the Librarian can no longer add or remove a library.

## 2026-12-24: topUp can send non-bounceable (script only)

No contract change. `scripts/topUp.ts` asks whether to send non-bounceable, and the default is no.
Blueprint ignores the `bounce` option and sends bounceable. On a masterchain account that is already
over its freeze limit, such as a Librarian left unpaid, a bounceable top-up freezes the account before
the coins land. With yes, the script gives the wallet the address in its non-bounceable form
(`wrappers/nonBounceable.ts`). TON Connect and `--deeplink` wallets take the bounce flag from that form.
The script refuses under a mnemonic wallet, which Blueprint signs with `bounce: true` whatever the
address, and refuses a raw address, which has no checksum. It warns that the amount must be larger than
the storage debt, because a smaller one goes to the debt and the account still freezes (a frozen account
that still owes more than 1 GRAM is deleted), and that it does not unfreeze a frozen account. The script names the network first, since a Blueprint config can pick it without asking, and refuses
an address whose testnet flag does not match the network. The
confirmation names the form and the network, and after sending the script prints an
explorer link to check the incoming message. `tests/NonBounceable.spec.ts` pins this against Blueprint 0.45.0. Left open: a
testnet top-up through TON Connect before the first mainnet use, and moving `LibrarianFreezeSoon` and
the "freezable" half of `LibrarianFrozen` to this script. A frozen account needs a message carrying its
exact state. (Corrected 2026-12-29: that cannot restore the Librarian, see that entry.) Declined: signing in the script with
`@ton/ton`, which would keep a key outside Blueprint. See `docs/specs/2026-12-24-topup-non-bounceable.md`.

---

## 2026-12-24: stake and recovery messages to the Loan are non-bounceable

**Treasury code** `1383982e4f8fbdef3bc5791e0877ccb74445cfb515332ef8f60880b01dffb29f`, deployed 2026-12-24 17:10:37
UTC, source verified · No migrator · The 11 in-flight Loans were read at the upgrade: all active, no
debt (`docs/deployments.md`)

Fixes a critical bug reported on 2026-12-22 by Dickson Wu. Anyone could deploy their own future Loan
early and let it fall more than 0.1 GRAM into storage debt, which takes 8 days with the 2026-12 Loan
code. Then they could win a loan with a stake signature the elector rejects. The debt survived the
treasury's bounceable `proxy_new_stake`, because a bounceable message runs the storage phase before the
credit phase. The elector's bounceable answer then froze the Loan and bounced, and the elector drops
bounced messages, so the whole stake was lost. Done the same way to honest borrowers' Loans, it froze
them and blocked recovery until each was repaired by hand.

The treasury now sends `proxy_new_stake`, `proxy_recover_stake` and the governor's `send_message_to_loan`
non-bounceable. The credit phase runs first, so the debt is paid out of the message before the Loan
reaches the elector. A governor pull to a frozen or missing Loan, or with a body the Loan rejects, now
leaves its coins there instead of bouncing them back. `scripts/sendMessageToLoan.ts` now attaches 1 GRAM
instead of 0.1, so a Loan's debt cannot use up the pull before its gas, and it warns that a failed pull
does not bounce. The Loan code and the message bodies are unchanged. New tests
(`tests/LoanFreeze.spec.ts`) run the attack against the live elector code.

Left open, accepted by Behrang for this release: an untouched prepared Loan's debt has no cap, so its
stake can come back a few GRAM short, mostly at the pool's cost below the fine tolerance. Charging that to the borrower, a reserve kept in the
Loan, self-destruction of a finished Loan, and a treasury withdraw from a destroyed Loan go to a later
Loan-code spec. Declined: a random salt in the Loan address, and a top-up stopgap before the fix. See
`docs/specs/2026-12-24-loan-messages-non-bounceable.md`.

---

## 2026-12-23: deployment log in the repo (docs only)

No contract change. The deployment log moves from the Telegram channel `@hipo_deploy` to
[`docs/deployments.md`](docs/deployments.md), so it is versioned and anyone can read it beside the code.
Every post was checked against the chain. That found two wrong dates in the channel, one upgrade it
missed (2026-09-09, `22d7118e…`) and eight unlogged deploys before 2026-08-25, mostly migration steps.
It also found that the 2026-09-05 entry below named the wrong code hash; it is corrected to the one the
treasury ran, `613a0184…`.

---

## 2026-12-23: verify reads the verifier's payments in pages (script only)

No contract change. `npm run verify` failed after the recovery release with HTTP 500 ("context deadline
exceeded") from toncenter's testnet index, which no longer answers a request for the verifier's last 100
transactions, and answers only the newest page of 25. `tools/verify.ts` now reads that list in pages of 25. A
later page that fails ends the search early, so the worst case is paying the verifier again in testnet GRAM; a
429 on any page is still retried. With it the treasury (`4a3e7b3b`) was verified, reusing an earlier payment.

---

## 2026-12-23: showState shows a loan's seat rate as bid (script only)

No contract change. `scripts/showState.ts` undid a scaling of the stored seat fee by (loan + top-up) / loan
that the treasury dropped with the December 2026 bundle (`bd1bec3c`), where the top-up became share-only and
pays no seat fee. So every staked loan with a top-up showed a rate below its bid, in red when that fell under
the minimum: in round 1798000392 a seat fee of 45.9 GRAM on an 850,000 loan with a 75,971 top-up showed 49.57,
not 54.00. It now shows the stored fee over the loan. No loan decided under the older code is left. The same
error on hipo.finance/borrowing/ was fixed the same day.

---

## 2026-12-23 — Recovery retry, fine charging, a stored maximum stake and governance guards

**Treasury code** `4a3e7b3bd8881cdfa2c261033bd5bb65c79d40ad36444f1b956fd277a15d6695`, deployed 2026-12-23 08:50:13
UTC, source verified · Loan code `ebf8672fa851e27cd75674b10b985d50a5cf436bac774957d47dc10d4767b2ee` (full code,
not a library) for rounds from 1798131464 · Migrator `upgrade-code-test/AddLoanCode202612` (rollback:
`upgrade-code-test/RemoveLoanCode202612`, possible until round 1798065928 started at 22:45:28 that day) · Loan
limits 700,000 to 3,000,000 set by the governor at 09:32:41 · Spec
[`2026-12-16-recovery-retry-and-governance-guards.md`](docs/specs/2026-12-16-recovery-retry-and-governance-guards.md)

An outside researcher's report of 2026-11-29 found gaps that are still in the live treasury (`bd1bec3c`).
Gaps 1 and 2 were live until this release was deployed: gap 1 needs an elector answer with no credit, and gap 2
needs the halter.

- **A "not yet" answer is put back, not booked as a total loss.** An elector answer with no credit used to
  book the whole loan as a loss, keep the borrower's collateral and delete the round, with the stake still
  frozen in the elector. Now a `recover_stake_result` with `ok` false and less than the principal returns the
  request to `staked`, and the round stays `recovering`. The whole answer goes back to the loan, less the
  `top_up`'s forward fee. The halter or governor asks again with `retry_recover_stakes`, and pays for it: the
  message must carry `get_retry_recover_stakes_fee(round_since)` (the round's `size` times the
  `recover_stake_fee` and the treasury's gas per loan, plus `max_gas_fee`), or it is refused with exit 101.
  An earlier draft kept one `recover_stake_fee` per put-back and paid retries from the balance: each retry
  then cost the treasury about 0.126 GRAM per loan with no cap, and the loan's balance reached 0, so after
  about 6 days without credit the loan froze from unpaid storage and stopped answering. Only the governor
  may pull a loan with `send_message_to_loan`, in every state: a no-credit answer is put back in `held` as
  well as `recovering`, so about 40 cheap halter pulls could otherwise empty a put-back loan's balance and
  freeze it the same way. The halter uses `finish_participation` in `held` and the paid retry in
  `recovering`. Refusing the halter in `recovering` only was declined, since `held` stayed open. There is no time limit,
  because a failed election can hold stakes for days.
- **`settle_lost_loans` (governor only) gives up on a round.** It sets `stake_held_until` to 1, asks every loan
  in `staked` once more, and from then on a no-credit answer settles as a loss, as before. The treasury cannot
  see the elector, so `scripts/settleLostLoans.ts` refuses while a loan has credit or the election still holds
  frozen stakes. A loan waiting on the elector holds the round's payouts until it answers or is given up.
- **A fine is paid by the borrower.** Every answer in a recovering round is parked, and the round's loans
  settle together in a batch (`settle_parked_loans`, a chain of self-messages; `retry_settle_parked` restarts a
  stopped one, halter or governor). A loan whose elector reward fell short of the round's best yield per coin
  by more than 2 GRAM plus 1 GRAM per million staked is charged the gap, at most one network fine, out of its
  collateral, and the pool take and the burn stay what they would have been without the fine. Before, the pool
  and the burn absorbed about 97% of a fine. The comparison uses the elector value, which a new loan code
  reports in a trailing `elector_value` of `recover_stake_result`, so coins sent to a loan cannot move it.
  Borrowers now see `loan_result` and `log_repayment` at the batch, minutes after their own answer. With no
  seat fee recipient set, the batch's `take_profit` also carries the seat fees, as the live code's sweep did.
  The leftover of each `recover_stake_fee` now stays as surplus instead of going to the governor. The best
  yield is kept on the participation record (a new optional tail) as answers park, so the batch is one pass.
- **A stored maximum stake.** The stake ceiling has a third term, `maximum stake × 10^9`, kept in the slot of
  the retired `stake_cap_floor` (index 30 of `get_treasury_state`, 0 for none, so nothing changes until it is
  set). Without it a loan at the top (4.5 times the minimum) is partly elected as soon as one validator below
  the minimum loan is elected, and the unused part earns nothing. The first range is 700,000 to 3,000,000,
  reviewed weekly. A new `set_loan_limits`, governor only (the halter is refused), sets both limits and
  replaces `set_min_loan` and `set_auction_floors_v2`, which the router now refuses. A change of either limit
  is refused from the close until the round starts. One governor op for the limits, because the pool floor no
  longer has a setting (next item). It keeps the old pool floor rate bits of `auction_floors` as they are, so a
  rollback to `bd1bec3c` still finds the 570,000 floor.
- **The pool floor follows the measured rates (decided 2026-12-21).** The governor's pool floor rate is gone:
  a request's floor is the pool's take of the higher of the last two measured rates on its loan, and index 34
  of `get_treasury_state` returns that rate. A hand-set constant had to be checked against the network's yield
  and changed by the multisig, and one set above the share an elected loan pays made elected loans pay the
  floor, fail the measured-loan test, and left the measured rate unable to fall. The floor now applies only to
  answers the elector did not fully pay: the batch waives it for an elected loan whose whole shortfall against
  the reference yield the fine charge made up (within one fine). An elected loan more than one fine short, an
  unelected loan, an instant rejection, a given-up loss, a governor pull in `held` and every loan of the older
  code pay it as before. The deposit pricing's rate cap and pricing rate lose the grossed floor rate: with no
  measured history the floor and the pricing rate are 0. The floor moves when a round settles. After the code
  review and the money audits (owner decision 2026-12-21, "90% floor bound"): a waived answer pays at least nine
  tenths of the floor, so a fined loan that sets the reference yield cannot hand the pool about 97% of its fine;
  only a waived answer is measured, so a gift to an unelected loan's contract or a top-up-weighted loan cannot
  drag the rates; a settlement lowers the rate by at most 10% (and raises it by at most 25%); `min_payment` is
  `muldivc(index 34, loan, 1e9)` so readers match it exactly; the batch cursor no longer overflows at the highest
  address. Rejected:
  charging an unelected loan the round's reference yield (the charge is capped at one fine, so sitting out
  would cost about 101 GRAM against the pool's loss of about 615), parking instant rejections until the
  batch, and a measured floor on every loan (the rate could never come down).
- **Governance guards.** `retry_burn_all` is governor only, because a start index at or past the collection's
  end deleted a round with live bills. `upgrade_code` is refused while a round is `distributing` before its
  `round_since`, so no upgrade lands inside a decide chain. `vset_changed` takes the larger of the stored and
  config 15's `stake_held_for`, so a network change to the hold time no longer makes the treasury ask early.
- **Notes.** Comments fixed at the participation count (up to 8 rounds) and at `pack_participation` (at most
  four of the seven dictionaries non-empty). `get_surplus` is low mid-round by the rewards already booked,
  and `total_recovered` is left alone, since every reader uses it.
- **Fee constants.** `gas::recover_stake_result` rises from 66,000 to 100,000 gas (a park and its share of the
  batch), so `request_loan_fee` rises by 34,000 gas, at most about 14 mGRAM. `gas::send_unstake_all_cost`
  (14,181) is new: the frozen `gas::send_unstake_all` is 150 gas short since the treasury's code grew.
- **Upgrade and rollback.** The migrator adds the new loan code to `loan_codes` for the rounds after the
  upgrade, refuses while a round is `distributing` (`0xa101`), and refuses unless the next round already has
  a participation that has not started yet (`0xa106`), so a bid signed before the upgrade keeps its loan
  address. It also refuses a second run (`0xa108`), whose second entry the rollback migrator would not
  remove. The live code cannot
  read a new loan's answer (its `end_parse` fails on `elector_value`, exit 9), does not see parked answers,
  and would keep deriving later rounds' loans from the new code. So a rollback to `bd1bec3c` carries the
  migrator `RemoveLoanCode202612`, which removes the new loan code and refuses while a round is
  `distributing` (`0xa101`), a round of the new code is past bidding or has a bid (`0xa102`), a round has a
  parked answer (`0xa103`) or a put-back loan (`0xa104`), the entry is already gone (`0xa105`), or bidding is
  open for a round of the new code (`0xa107`). The window ends when the round that existed at the upgrade
  starts (about 18 hours at most). After that a fault is fixed by a new
  upgrade. A rollback build that reads both was declined: more code to audit, for a short window.
- **Readers update first.** Every reader that computes the ceiling from index 29 must read index 30 before a
  non-zero value is set: fleet-borrower, the public borrower (`limits.go`, and `floors.go`, which still reads
  index 30 as `stake_cap_floor`), gauge, the sdk, poker if it shows the ceiling, and the website's auctions
  page and fit calculator. A reader not updated may build a bid over the stored maximum, which is refused.
  The run-book and the poker README name `set_min_loan` and the halter for `retry_burn_all`, and the
  `TreasuryRoundStuck` page needs the steps `retry_recover_stakes`, `settle_lost_loans` and
  `retry_settle_parked`. The explorer actions parser needs the trailing `elector_value`. Check that no alert
  watches `total_borrowers_stake`, which rises while answers are parked.
- **Declined:** a time limit on the put-back, a per-loan give-up, a stored flag for the given-up state, a
  collection guard and a bill count in the treasury, changing `total_recovered` for the double count, a
  reference yield from the whole reward or from the recent rate, parking only answers below a band, raising
  the pool floor, a stored recovered amount per loan, binding `vset_changed` to the round's own election, and
  a minimum interval between retries (it slows the treasury's cost of retries but does not cap it).
- **Accepted, left open:** a loan partly elected because a validator under the maximum stake divided by 4.5
  is elected. Recovered too early it is booked as a loss, and the governor repairs it by hand (pulls the
  stake, refunds the borrower, clears `deficit`); recovered on time it pays the fine charge for the unused
  part, at most one fine. The minimum can be lowered at the round's start so that a small bid lands,
  then raised back, or raised just before the close to invert two bids' rank (the pool loses about 9 to 20
  GRAM); only the governor sets the limits. Two fines on one loan in one round are
  charged once. A loan stuck in `recovering` with no answer coming (a bounced `proxy_recover_stake`) is
  reached only by the governor's `send_message_to_loan`. An upgrade while a `settle_parked_loans` chain runs
  is not guarded; `retry_settle_parked` resumes it. Pending take of lost loans stays in the deposit price
  while a round waits, as it does in every open round. One borrower holding every elected Hipo loan and
  fined every round can lower the measured rate by 10% a settlement, about 98 GRAM a loan a round to the pool
  once the nine tenths bound stops binding (owner decision 2026-12-22): an alert on the measured rate and a
  governor reset with `set_deposit_pricing` are the response.

---

## 2026-12-16 — Loan size limits, share-only top-up, deposit pricing from recent rewards

**Treasury code** `bd1bec3cca450337ba3697d38ce664ba34b897680d753e354f65ca93afda03aa`, deployed 2026-12-16 09:19:58
UTC, source verified · Migrator `upgrade-code-test/GuardNotDistributing`, rollback `StripBundle202612` · Specs
[`2026-12-12-loan-size-limits.md`](docs/specs/2026-12-12-loan-size-limits.md),
[`2026-12-12-leftover-top-up-share-only.md`](docs/specs/2026-12-12-leftover-top-up-share-only.md) and
[`2026-12-12-deposit-price-from-recent-rewards.md`](docs/specs/2026-12-12-deposit-price-from-recent-rewards.md),
amended by [`2026-12-14-close-ends-revisions-and-halter-min-loan.md`](docs/specs/2026-12-14-close-ends-revisions-and-halter-min-loan.md)

One upgrade for three fixes. A report on 2026-12-11 showed that a bid has no upper bound: up to 100 decoy
bids larger than the pool can lend evict every real bid and the round lends nothing. The seat fee auction
also left most of a round's leftover idle, and deposits were priced from a floor that sits below what the
network pays, which let a timed deposit take part of a reward.

- **Loan size limits.** The governor sets one number, the minimum loan, and the stake ceiling follows from
  it and network config 17 (4.5 times the minimum on mainnet). A bid must ask for at least the minimum,
  stay under the ceiling and sign config 17's `max_factor`. A small `max_stake` is raised to the ceiling.
  The slot of `stake_cap_floor` is retired, and the floors setter requires 0 there. The start is 680,000
  GRAM, the value already stored.
- **A tail fill.** Bids are lent whole in rank order. The first that does not fit gets what is left of the
  round if that is at least the minimum, with its pool floor and seat fee scaled to match. This closes the
  decoy attack: decoys must fit, so they must pay.
- **The top-up is share-only.** It owes no pool floor and no seat fee, so collateral that covers a loan
  covers any top-up and the leftover is lent. A top-up is at most the loan and never passes the ceiling.
  A new governor setting, the assumed fine part (`set_assumed_fine`, the halter may only raise it), sizes
  top-ups against a proportional fine if the network ever adopts one.
- **Deposits are priced from recent rewards.** The treasury keeps what the last two settled rounds paid
  per GRAM lent, fixes a pricing rate when a round opens for lending (the higher of the two, the pool
  floor and a margin, 2% to start), and uses it for the round's pending take. `set_deposit_pricing` sets
  the margin or the rates, and `scripts/setDepositPricing.ts` guards the rates against a typo.
- **The upgrade is one batch.** Upgrade, `set_assumed_fine(2^32 − 1)` for the upgrade round and
  `set_deposit_pricing`. `set_auction_floors_v2(585938, 680000, 0)` follows in a second order once the
  new code is confirmed, since the old code would read its 0 as no cap floor if the upgrade were refused.
  The governor resets the assumed fine to 0 once the upgrade round has left `distributing`. The guard
  migrator refuses while a round is `distributing`. The rollback to `7cc86109` needs `StripBundle202612`;
  without it the live code cannot parse the new storage.
- **The close ends every request.** From a round's close until `participate_since`, a revision of a
  standing request is refused with exit 201, as a new bid already was. A shrink after the close let a
  bidder fill the pool before the close and cut its loan once nobody could answer, leaving the room idle,
  and the tail fill now does the one honest job a shrink had. In the last 15 minutes before
  `participate_since` a revision may not lower its loan or its exact seat fee rate, because the close
  cannot move past it and nobody could answer. A borrower that raises its loan there rounds the new seat
  fee up.
- **The halter may raise the minimum loan.** A new message, `set_min_loan`, sets index 29 alone: the
  governor any valid value, the halter only a higher one, as with the assumed fine. A raise, by anyone and
  also through `set_auction_floors_v2`, lands only while bids are open and is refused with exit 113 from
  the close until the next round starts, so decide never runs under a minimum bidders did not see. The
  reason is that the minimum has to follow the electable line, which a multisig order is too slow for. The
  second order of the upgrade now sets 700,000 (the line 675,000 of election 1797213960 plus 25,000).
- **Getters append.** `get_treasury_state` returns 39 values, the new ones at indices 35 to 38 (the two
  rates, the margin, the assumed fine), and its participation records gain a tail. Index 29 now means the
  minimum loan.
- **Declined:** a partial fill with a cap and an idle remainder (`2026-12-12-oversized-bid-partial-fill.md`,
  superseded), a separate maximum number for the governor, and a time lock on the setter.
- **`gas::request_loan` rises from 53,000 to 70,000**, so `request_loan_fee` rises by 17,000 gas at the config 21 price (at most about 7 mGRAM). With the bundle's other gas raises the fee is 40,000 gas above the live code's, at most about 16 mGRAM on a live fee of about 0.725 GRAM.
  A new request or a revision that takes the eviction in a full book whose lowest key is a tie measured
  up to about 66,000; the fee now covers every accepted path. Borrowers read the fee live.
- **Declined, close and minimum:** a per-request minimum fill (the electable line is under the minimum
  today, and the halter's right keeps it there), and a refund at decide of whole loans below a raised
  minimum (one more way to cancel bids).
- **Accepted, left open:** a raise while bids are open can invert rank. With a request standing at the old
  minimum and a higher request whose remainder falls between the old and new minimum, decide lends the
  lower one whole and the higher loses its round (about 9 to 20 GRAM for the pool). The policy keeps it
  rare: raise early, and only by what is needed. The halter's raise has no upper bound, since a stolen key
  can already refuse every bid by stopping the treasury. The contract does not refuse a raise in the last
  30 minutes before the close; that is the halter's policy.
- **Accepted, left open:** up to one minimum loan (680,000 GRAM) can idle in a round when what is left
  after the last whole loan is under the minimum and no winner has room. A borrower can arrange it on
  purpose; the live code has the same remainder, and the per-round reports watch for it.

---

## 2026-12-11 — The seat fee auction

**Treasury code** `7cc8610979975320ace5b6500b2ab43874104f0d2f04449e33755942b645ace2`
· Migrator `upgrade-code-test/SeatAuction`, rollback `StripSeatAuction` · Spec
[`2026-12-09-seat-fee-auction.md`](docs/specs/2026-12-09-seat-fee-auction.md)

Borrowers now compete on the seat fee they offer Hipo, so the winner of a seat is the borrower that pays
the most per GRAM lent. Before, the flat seat fee did not affect who won, and the pool's share rose as
borrowers outbid each other. Stakers keep their reward share and get a governor-set floor per GRAM lent.

- **A new bid, `request_loan_v2`.** It carries `loan_amount`, `seat_fee` and `max_stake`, and bids rank by
  `seat_fee / loan_amount`. The old `request_loan`, `set_seat_fee` and `set_auction_floors` are refused
  with `invalid_op`, so old software fails loudly and loses only gas.
- **A minimum seat rate and a pool floor rate.** `set_seat_rate` and `set_auction_floors_v2` set them in
  nanoGRAM per GRAM lent, and change them only in the fee-change window. They reuse the slots of the flat
  fee and `min_efficiency`. A bid below the minimum is refused with exit 114. The setter scripts show and
  ask for rates in GRAM per million lent, so a value in the old units is caught before signing.
- **Collateral limits the top-up.** A loan is lent only as much as its collateral can pay for, and the rest
  goes to the other winners. Before, a top-up could exceed what the collateral covered.
- **The migrator refunds standing bids** and writes the starting rates (586 and 50 GRAM per million lent).
  It refuses to run inside a decide chain or from an hour before the next round's base close, so a late
  signature cannot leave a round unlent.
- **Getters append.** `get_treasury_state` returns 35 values, with 0 at indices 28 and 31 and the two rates
  at 33 and 34. `showState.ts` shows both rates and each request's seat fee rate.
- **Declined:** a flat price per seat, a split of the fee with stakers, hidden bids, and keeping
  `request_loan` with `min_payment` forced to 0.
- **Left open:** deposits priced between decide and settlement use the pool floor, so the gap to the real
  take widens when borrowers bid well above the floor. The outside readers and borrowers listed in the spec
  have to be updated before the deploy.
- **Accepted:** a winner that posts collateral at the exact minimum gets no top-up, so leftover capital
  the others can't absorb waits a round. The rollback can't land while a round is deciding, so a fault
  that leaves a round stuck there is fixed forward.
- **Cleanup (2026-12-10, no contract change).** The migrators of releases already on mainnet
  (`AddPendingTake`, `RemovePendingTake`, `DropInstantMintBit`, `StripSeatFee`) and their tests and
  fixtures are deleted. `tests/fixtures/treasury-live-*.boc` are re-captured from b8a49e87, and
  `TreasuryMigration.spec.ts` now rehearses `SeatAuction` and `StripSeatAuction` on that state. The
  wrapper and `showState.ts` no longer carry fallbacks for getter shapes older than 33 values.

---

## 2026-12-04 — The seat fee

**Treasury code** `b8a49e8704cad887db9a7b4f0ad42aa5d752bd6c42f389cb0e9bbee8f3a4e9f4`
· No migrator · Specs [`2026-12-01-seat-fee.md`](docs/specs/2026-12-01-seat-fee.md) and
[`2026-12-02-explicit-seat-fee.md`](docs/specs/2026-12-02-explicit-seat-fee.md)

Deployed 2026-12-04 at 12:38:49 UTC by the governor multisig (treasury transaction
`c333306035c6437cc80f7a25f5cc4729c1369c22477e0da37b8bb12efd87b492`); the gas excess, 0.998864932 GRAM,
returned to the governor. Checked afterwards: the code hash above is live and its source is verified on
verifier.ton.org; `get_treasury_state` returns 33 values with `seat_fee` 0; `get_loan_request` returns 10;
deposits at 13:43 and 13:49 UTC minted; both `fleet-borrower` hosts read the new code with a fee of 0.

The governor can now charge a flat **seat fee** per staked loan, paid by the borrower out of what it gets
back (after the pool's take and the burn, never more than its collateral holds) and sent to a recipient the
governor sets. Stakers' take, the HPO burn and the auction ranking are unchanged. The fee is 0 until the
governor raises it.

- **Bids state the fee.** `request_loan` takes an optional `seat_fee` after `max_stake` (absent reads as 0)
  and refuses with exit 112 unless it equals the fee the request will store: the current fee for a new bid
  or a revision before the close, the request's own snapshot for a shrink after it. Collateral must also
  cover it (exit 102). A borrower is never charged more than it stated.
- **The fee changes only in its window.** `set_seat_fee` refuses a change of the fee's value with exit 113
  while a normal bid can still land for the round open for bids, so a fee change never bounces a bid in
  flight. A change of the recipient alone is allowed at any time. The fee is capped at 1,000 GRAM.
- **Getters.** `get_treasury_state` appends `seat_fee` (31) and `seat_fee_recipient` (32);
  `get_loan_request` appends the request's `seat_fee` (10th value), the snapshot a shrink must state.
- **Every staked loan pays,** including one whose stake the elector rejects, so that bidding high with a
  stake meant to be refused, to keep honest borrowers out, costs the bidder.
- **Borrowers:** `fleet-borrower` v2.4.0 and the public borrower v2.5.0 (with `borrow.max_seat_fee`, the
  operator's consent, 0 unless set); sdk 8.3.0 reads the request's seat fee.
- **Declined / left open:** a share of above-the-line competition for Hipo; a separate `get_seat_fee`
  getter. A pre-September 16-bit-share request body now parses for 512 of 65,536 share values while the
  fee is under 256 nanoGRAM (accepted). Raising the fee waits for fleet-borrower's yield reading to learn
  it. An external report on the pushed code (the getter dropped the request's seat fee) was fixed before
  this deploy.
- **Fee raised to 10 GRAM** on 2026-12-06 at 09:28:55 UTC by the governor (`set_seat_fee`, exit 0, inside
  the window), after `fleet-borrower` v2.4.1 learned to count the fee in its yield reading (deployed
  2026-12-04). Recipient `UQAM_2BzopH51nBv4vAtfnK52EhO2XcwummVjOR3x5cLdhAf`. Requests stored before it keep
  their fee of 0; round 1796624136 (starting 2026-12-07 06:15 UTC) is the first whose loans pay it.

## 2026-11-28 — Deposits priced after the owing rounds settle

**Treasury code** `e968bebeeb1a8e71f5aba0611ec90e00bfc14b67b72d481356d95143326b4d9c`
· Migrator `upgrade-code-test/AddPendingTake` · The spec is not published.

Deployed 2026-11-28 at 05:36:45 UTC by the governor multisig, with the `AddPendingTake` migrator
(treasury transaction `e327deb4e4d5e382d8f6e4f315b738aebaeb1110e117dec941ba48f732fdddc4`). Checked
afterwards: the code hash above is live; `pending_take` is 1,680.348433080 GRAM for round 1795772168
and 3,553.767515430 GRAM for round 1795837704; `get_pending_take` answers 5,234.115948510 GRAM with
`deciding` false (the governance fee is 0, so net equals gross); `get_participation` parses for both
rounds and `total_staking` is 0. The first deposit after it (05:51:39 UTC, transaction
`745b273e6dfa227a1e881a93267556cd39c449fb1af38bf8facbc1b3ef47b2d4`) minted 0.828816143 hGRAM for
1 GRAM, exactly the new formula; the old rule would have given 0.829298080. `poker` and
`fleet-borrower` read the new state cleanly.

A deposit made just before a round settled minted at the rate before that round's reward, so it
collected the reward without its coins ever being lent, and unstaking right after locked in the gain
at the expense of the other holders. That is fixed. No one used it: a chain scan of every deposit
through 2026-11-27 found no such round trip.

Now a deposit always mints at once, at the price after the owing rounds settle:
`tokens = coins × total_tokens / (total_coins + P_net)`. `P` is the sum of the `pending_take` stored
in every participation from `distributing` to `recovering`, and `P_net` is `P` less the governance
fee. A participation gets its `pending_take` in `decide_loan_requests` and loses it in
`recover_stake_result`. A deposit is refused with exit code 111 (`deciding_loans`) while any
participation is `distributing`, the 0 to 3 seconds in which a round's loans are decided, once per
round; sent bounceable, it bounces with its value. Of 3,374 historic deposits, none would have landed in that window.

- New getter `get_pending_take`: `(P_net, deciding)`. `get_participation` keeps its shape; the stored
  participation record gains a trailing `pending_take`.
- The `instant_mint` flag, its setter `set_instant_mint` (0x535b09d2, retired for good) and the
  deferred deposit path are removed. `get_treasury_state` still returns 31 values; its
  `instant_mint` slot is now always true. Deferred unstakes are unchanged, and
  `retry_mint_bill` now refuses a deposit bill.
- `gas::deposit_coins` is 30000, sized for the comment ("d") route with a deep dictionary.
- One flaw in the upgrade itself: its return address was `addr_none`, because the script defaulted to
  the sender's own address and a multisig has none. So `upgrade_data`'s gas excess was dropped and
  about 0.998 GRAM stayed in the treasury as surplus. It is not in `total_coins` and can be withdrawn
  as surplus. `scripts/upgradeCode.ts` now names the governor as the return address, and refuses to
  send while a governor handover is pending or when a signer with a known address is not the governor,
  so the excess cannot go to a governor that was replaced in between.

Declined:
- a safety margin on top of the price, because honest depositors would pay it and it adds a setting
  to tune;
- retrying a refused deposit instead of rejecting it, because the window is 0 to 3 seconds, no deposit
  has ever landed in it, and a retry adds a self-sent deposit path to the audited money flow;
- keeping the `instant_mint` flag, since deferred deposits are what the fix removes.

---

## 2026-11-22 — Soft close of the loan auction

**Treasury code** `5f22ab654edd76d8e96cbf1740d981fe1e78c9493f008b613d839d219f520b8a`
· Spec [`2026-11-17-soft-close-four-hours.md`](docs/specs/2026-11-17-soft-close-four-hours.md)

Deployed 2026-11-22 at 09:33:56 UTC by the governor, with no migrator (treasury transaction
`5737e9bb9915720c11ee5fe1a37d46f9545f74afaaebd710e6f4ff916b4509c8`). Checked afterwards: the code
hash above is live, `get_auction_close` for the next round answers status 0 with its close four
hours before `participate_since`, and `get_treasury_state` still returns 31 values.

The last bidder before `participate_since` could copy the best bid with a smaller loan, win the tie
and leave no time to answer. Now new bids stop four hours earlier. A bid in the last 15 minutes
before the close moves the close 15 minutes past it, never past `participate_since`, so an outbid
borrower can always answer. After the close a borrower may only shrink its own request. A shrink
can't enlarge the loan, lower the exact price per GRAM, raise `max_stake` or pass another request.
It keeps the share and fee rate it had. New getter `get_auction_close`. No layout change: an open
round keeps the close in its `stake_held_until` slot.

Declined:
- a close at 15 minutes after the first bid, because the first bidder would choose when the clock
  starts;
- a price cut after the close, found by the money audit;
- a rise out of an equal-key bucket, found by its re-check.

Accepted, recorded in the spec:
- a shrink may let a higher-ranked request push out a lower one;
- a size bluff.

---

## 2026-09-29 — Auction floors and forced accrual

**Treasury code** `36179377e9cbc69dd7259a76ce67a7a2021ea577a850c8719ef940b6b8f0a9cf`
· Specs [`2026-09-28-auction-floors-and-forced-accrual.md`](docs/specs/2026-09-28-auction-floors-and-forced-accrual.md),
[`2026-09-29-loan-config-cell.md`](docs/specs/2026-09-29-loan-config-cell.md)

Deployed 2026-09-29 at 13:02:29 UTC by the governor, with the `AddAuctionFloors` migrator (treasury
transaction `ad986fb6d78a059aa0b62c4834c5f9d891ecb8644825af7fa5967d83a42da6d1`). On 2026-10-26 the
governor lowered `min_efficiency` from 620 to 600 with `set_auction_floors`; the other two floors
are still at their starting values.

Closes two ways to keep capital from being lent to an elected validator. The `request_loan` message
does not change; what a bid gets does:

- **Floors**, governor-set with the new `set_auction_floors` and all 0 for off: a bid below
  `min_efficiency`, or with `loan_amount` + collateral below `min_request_stake`, is refused and its
  collateral bounced; a non-zero `max_stake` below `stake_cap_floor` is raised to it and stored raised.
- **The leftover goes where there is room.** What a capped loan cannot take is shared among the other
  accepted loans, each up to its own cap and at its own rate, instead of staying in the treasury. While
  no cap binds, the shares are exactly proportional, as before.

`get_treasury_state` gains three values, appended. `get_participation`'s `accepted` dict, non-empty
only while a round is being decided, is keyed by 416 bits instead of 256. `accepted` and `accrued`
are internal to the loan decision and not an interface: do not parse them. Read `staked`, or
`get_loan_request` for one borrower.

Storage is reorganised by the upgrade's migrator. The loan-side settings (`governance_fee`,
`borrower_fee`, `reward_share`, `rounds_imbalance`, the three floors) and `loan_codes` move into one
loan config cell, in the root's ref slot `loan_codes` had. So only lending handlers open them, and
operations that do not lend burn a little less gas. The floors are required fields, written with the
starting values (efficiency 620, loan + collateral 680,000, cap floor 2,500,000), so they apply from
the first request after the upgrade. No getter or message changes.

---

## 2026-09-26 — A borrower-set cap on the stake a loan request will accept

**Treasury code** `54d84afcf4201d5db915cf4cbc16a74f7d50df1ea71aa7e259e2b0fb9e134e59`
· Spec [`2026-09-26-request-stake-cap.md`](docs/specs/2026-09-26-request-stake-cap.md)

Deployed 2026-09-26 at 08:49:57 UTC, while the round opened at 04:50:20 was accepting requests but
before any had been sent to it, so no standing request was affected.

Closes the known gap below. **Breaking for borrowers:** `request_loan` requires `max_stake` right
after `min_payment`: the most the loan will stake in total, loan + accrue + collateral (own stake
included), or 0 for no cap. `decide_loan_requests` stops a capped loan's accrual at the cap before
the collateral check and the scaling, and what it does not take stays in the treasury for the next
round. A cap below `loan_amount` + collateral is refused. A body without the field is refused and its
collateral bounced, and the code before this release refuses a body with it, so borrower software
switches on the treasury's code hash; [`HipoFinance/borrower`](https://github.com/HipoFinance/borrower)
v2.1.1 and later do, and v2.0.0 cannot bid after the upgrade. A request with 0 is decided exactly as
before. The request cell
gains the field; requests packed by the previous code read as uncapped, so there is no migrator.
`get_loan_request` gains a ninth value, appended.

---

## 2026-09-26 — Accrued capital priced at the bid's own rate

**Treasury code** `f003de4b9ab34a61dd7d70a0a68a5faaf6ac0a8821ff2d720f9fecf8dd71475d`
· Spec [`2026-09-22-price-accrual-at-bid-rate.md`](docs/specs/2026-09-22-price-accrual-at-bid-rate.md)

Announced 2026-09-23 and deployed 2026-09-26 at 03:29:35 UTC, inside the gap after round
1790398216 was decided (02:18:47) and before the next round opened (04:50:20), so no bid made under
the old rule is decided under the new one.

When a round's leftover accrues to a loan, the loan's `min_payment` is scaled by
`(loan_amount + accrue_amount) / loan_amount`. Borrowers are ranked on `min_payment / loan_amount`;
from this release that number is what they pay per GRAM of everything they stake, rather than per
GRAM requested. The pool collects at most the reward plus the borrower's collateral. No storage,
message or getter changes; no migration.

**Known gap, found after the announcement:** the elector pays nothing on stake above its cap, but the
scaling charges the bid rate on everything lent. A loan that ends up with most of the pool -- the only
one accepted, say -- can pass that cap, and then even a `min_payment` at the pool's contractual share
binds. With the pool (~3.7M) above the cap (~3.06M) today, careful borrowers price below the bare loan
to stay safe. Closed the same day by the stake-cap release above.

---

## 2026-09-21 — Reward share set by the protocol

**Treasury code** `6cd64455cf733d84a56da540b1ad757e966bdbe8146fe32d52c01efc038a8c6c`
· Specs [`2026-09-19-protocol-set-reward-share.md`](docs/specs/2026-09-19-protocol-set-reward-share.md),
[`2026-09-20-prepaid-request-fees.md`](docs/specs/2026-09-20-prepaid-request-fees.md),
[`2026-09-20-remove-retry-distribute.md`](docs/specs/2026-09-20-remove-retry-distribute.md)

**`borrower_reward_share` is no longer bid.** It is a protocol parameter the governor sets with the
new `op::set_reward_share`, held in the extension as a `uint16` after `borrower_fee` and snapshotted
into each request at `request_loan` — exactly as `borrower_fee` already was, so a bid already made
cannot be repriced. It was seeded at `1799`, the value every request on chain had been bid at, so
the release changed no economics on landing.

The pool's take on a loan is `max(min_payment, reward × (65535 − share) / 65535)`, and while the
borrower chose the share, the borrower chose which of those two terms binds. A bid of share 65535
with `min_payment` 0 makes both zero, and a last-ranked bid still wins whatever the bids above it
leave — so the pool could be paid nothing for lending its coins, and rank could be bought with one
quantum of `min_payment` and taken back in the share. With one share for every bidder,
`request_sort_key` is unchanged and now orders bids exactly by what the pool receives, and the pool
has a floor of `(65535 − share) / 65535` of every reward where it previously had none.

That floor is on the **split** of a reward, not on revenue: a stake the Elector accepts but does not
elect earns nothing, and a share of nothing is nothing. Unchanged by this release.

**Prepaid request fees are held back from instant unstakes.** A `request_loan` prepays the gas its
round spends on `proxy_new_stake` and `proxy_recover_stake`. `distribute` and `calculate_min_coins`
already reserved that money, but `reserve_tokens` and `burn_tokens` did not, so an instant unstake
could take it and leave a round unable to pay for its own message chain — a fixed 10 GRAM storage
floor against a need that grows with the number of bidders. Root gained `total_request_fees`
(`coins`, after `total_borrowers_stake`), maintained where a request's lifecycle begins and ends and
subtracted in those two handlers and in `get_max_burnable_tokens`. The migrator reconstructs it by
walking `participations`. No unstake is lost to it: an instant unstake it blocks takes the deferred
path, as one already does whenever the pool is short.

**`retry_distribute` is removed**, op `0x6ec00c48` retired and not reused. Re-running `distribute` on
a round that had already run `decide_loan_requests` erased that round's accepted and accrued requests
without refunding them, and left `total_borrowers_stake` counting collateral nothing could release.
It had never been run on mainnet.

`get_treasury_state` **appended** `reward_share` and then `total_request_fees`, taking it from 26
values to 28.

**Integrators:** `op::request_loan` is a **breaking change** — the 16-bit `borrower_reward_share` is
gone from the body, and a message still carrying it throws at `end_parse` and bounces, with the
collateral intact but the round missed. Borrowers must roll with the treasury, and must now read
`reward_share` from `get_treasury_state` (index 26) to price a bid at all, since they can no longer
state it. Getter positions 0–25 are unchanged and keep their meaning. Anything that parses
`request_loan` bodies out of blocks must accept both shapes and go on accepting both: every request
made before the upgrade carries the share, and those bodies stay on chain.

## 2026-09-09 — Burner repointed

**Treasury code** `22d7118ecc29fdab794f99a4111b503e20d995ceec725eca6d6da5808b05acc8`

`burner::addr` now names `EQDcjZDWvotoVE0X4HSdt2pR3b2sBZ4XikzSVSdPiqdQMLRK`. The first burner had
no `set_code`, so the gas fix and upgrade hatch it needed could not be delivered to it — it had to
be redeployed, and the address moved with it. The replacement is upgradable in place.

Code-only: `burner::addr` is compile-time, so storage was untouched and the getter still returns 26
values. Reverting only that constant reproduces the previous release's hash byte-for-byte.

**Integrators:** nothing to do. Anything keyed on the *burner* address rather than the treasury
needs the new one.

## 2026-09-07 — Two-round rate window

**Treasury code** `430d16608514e5b924e6abc8621820dc4b5328baab456a71fc114e2e6d978dd6`
· Spec [`2026-09-07-two-round-rate-window.md`](docs/specs/2026-09-07-two-round-rate-window.md)

- The rate window is measured in `burn_ready_participations`, once per barrier release, instead of
  at settlement. Settlement is not ordered, so the old placement paired a delta from one event with
  an interval from another; at the barrier the pairing is exact.
- The window spans **two** releases rather than one, which cancels the round-to-round oscillation
  `rounds_imbalance` produces. `round_duration` was renamed `window_duration` — same position, same
  width, about twice the value (131072).
- `mid_rate` and `mid_round` were **appended**, taking the getter from 24 values to 26.

**Integrators:** positions 0–23 are unchanged and keep their meaning, so anything that annualises by
dividing the year by the published span keeps working and simply stops seeing a sawtooth. Divide by
`window_duration`, never by a round length — that roughly *squares* the APY. `@hipo-finance/sdk`
exposes `computeApy`.

Appending was chosen as the safe option and still broke one reader: `gauge` asserted the tuple's
exact *length* rather than indexing into it. Worth knowing before assuming an append is free.

## 2026-09-06 — Round duration published

**Treasury code** `572a7f2fa7b767fd4d1913d1b4136be3b034b9edd628be027370859a84edd065`
· Spec [`2026-09-06-round-duration.md`](docs/specs/2026-09-06-round-duration.md)

Published the interval the rate pair grew over, so consumers could annualise without guessing a
round length. Getter went to 24 values.

Partly superseded the following day by the two-round window, which kept the field and its position
and changed what it spans.

## 2026-09-05 — Borrower fee and the HPO burn

**Treasury code** `613a0184bbce5d6729a7fa77fad1e9dcd4b7b58998b2eb4237ecf1352f9f463e`, deployed 2026-09-05 17:29:33
UTC (read from the chain on 2026-12-23; this entry first named `200e5623…`, a code the treasury never ran)
· Spec [`2026-08-31-borrower-fee-hpo-burn.md`](docs/specs/2026-08-31-borrower-fee-hpo-burn.md)

A governance-settable share of the borrower's **contracted** reward is taken at loan recovery and
sent, in GRAM, to a burner contract that stakes it, buys HPO on DeDust and burns it. It is charged
from the borrower's side, never carved out of the pool's take, so the exchange rate is untouched.

Three stored layouts changed together, converted by one migrator:

- the extension gained `borrower_fee` (`uint16`)
- every request gained a 16-bit `borrower_reward_share` and a 16-bit `request_fee`
- each participation's `sorted` dict was rekeyed from 112 to 120 bits

**Integrators:** this is a **breaking change to `op::request_loan`** — `borrower_reward_share` is now
a `uint16` out of 65535. Borrowers must be rolled with the treasury; port an existing bid by
multiplying by 257.

## 2026-08-25 — Deficit field

**Treasury code** `48d47fa20efa18bd99c5d49228d132e07023b345b8c56a5746f106e5a6cadfe0`
· Deployed 08:37:57 UTC

Records what a defaulting borrower's collateral could not cover, so pool losses are visible and the
governor can clear the counter deliberately rather than the shortfall being silent.

**Integrators:** this one **broke readers**. `deficit` was *inserted* at index 5, the slot `parent`
had occupied, so anything reading position 5 as an address started throwing. `vesting`, `club`,
`dune` and `burner` were all broken by it and were not noticed until a census on 2026-09-07. It is
the reason later releases append rather than insert, and the reason
[`scripts/upgrade_treasury.md`](scripts/upgrade_treasury.md) now carries a list of every known
reader of `get_treasury_state`.

## 2026-07-16 – 2026-08-24 — Earlier changes in this period

These reached mainnet, but this repository does not record the dates, so they are grouped:

- **Dead shares.** The treasury holds unowned shares backed by the 10 GRAM storage buffer, which
  keeps both totals permanently positive: no zero-guards, no "last staker" case, and the
  first-depositor inflation attack strictly loses money. Verifiable on chain — the treasury's
  `total_tokens` exceeds the parent's jetton supply by the dead amount.
  Spec [`2026-07-18-mint-dead-shares.md`](docs/specs/2026-07-18-mint-dead-shares.md).
- **Zero-token deposits rejected**, so a deposit too small to mint anything fails instead of
  donating itself. Spec
  [`2026-07-17-reject-zero-token-deposits.md`](docs/specs/2026-07-17-reject-zero-token-deposits.md).
- **Postponed-unstake bill fix** — it used the wrong round's collection and bill code.
- **GRAM / hGRAM rebrand** completed across the contracts, tests and docs.

Also in this window, a run of recovery-path corrections: reward ordering enforced before a round's
deposit bills burn; a round that made no loans kept until its bills burn; an unstake that can
neither be paid nor postponed rolled back; a retried bill minted on the parent it was validated
against; `current_vset_hash` read instead of `total_recovered` before messaging a loan; unattributable
coins kept rather than dropped; a stale `distribute` self-message refused; the borrower repaid when
a round settles at a loss; and governance able to re-run the settled-round scan.

---

## Not on chain

Changes to how the contracts are built, tested, deployed and documented. No effect on a deployed
contract, but they are why the releases above could be made.

### Upgrades

- **Migrations travel in the upgrade message.** A storage migration is a `migrate_code` cell the
  treasury blesses and executes once, before its own `load_data()` and governor check. One signed
  transaction, nothing one-off stored on chain, and the released code hash stays the hash of the
  plain contract. It replaced a two-deploy paste-and-reset procedure.
- **The upgrade script dry-runs against the live account.** It fetches the treasury's real code and
  storage, replays the whole upgrade in a sandbox, and prints a field-level diff before asking for
  anything — so an operator approves observed behaviour on real state rather than a description of
  intent. It also prints the migrator's full source and demands its hash typed back.
- Dangerous parts of the upgrade output are coloured to look dangerous.

### Tests

- **Gas constants are checked against what the operations actually cost**, so a declared bound
  cannot drift from reality unnoticed.
- **The wallet code deployed on mainnet is tested**, not just the current source — including the
  upgrade, `unstake_all` and rollback chains.
- **Migrations are rehearsed against the captured live treasury account**, chained through every
  previous migrator so each keeps being tested against the layout it was written for.
- **Type-checking runs before the tests.** `npm test` runs `pretest`; `npx jest` and
  `npx blueprint test` skip npm scripts, so a type error could reach a deploy script past both.

### Documentation

- [`docs/architecture.md`](docs/architecture.md) — how the contracts fit together and the invariants
  a change must preserve, including the cash cycle and why `available_ton` leaves `total_staking`
  alone.
- [`docs/specs/`](docs/specs) — one spec per feature or behaviour change, written before the code.
- [`scripts/upgrade_treasury.md`](scripts/upgrade_treasury.md) — the upgrade runbook and the record
  of every upgrade run, plus the census of everything that reads `get_treasury_state`.
- `docs/integration.md` moved under `docs/`, and the README was overhauled.

### Tooling

- ESLint moved to flat config for ESLint 10, and vulnerable transitive dev dependencies were cleared
  (twice — 2026-07-24 and 2026-09-09).
- Project subagents and an orchestrate workflow under `.claude/`.
- **`npm run state` shows the treasury state faster** (2026-10-26): it loads `showState` without
  type-checking (about 3 s saved; scripts that send still type-check, and `npm run check` covers it),
  and with a toncenter API key in `blueprint.config.ts` its reads go three at a time. Without a key
  they stay one at a time, because toncenter then allows one call a second.
