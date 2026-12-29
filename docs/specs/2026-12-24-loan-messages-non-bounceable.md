# Stake and recovery messages to the Loan are non-bounceable

**Status:** implemented and deployed 2026-12-24 17:10:37 UTC (treasury code `1383982e…`). Approved (Behrang, 2026-12-24; spec audit: audit twice). Amended 2026-12-24 with Behrang's
yes: `send_message_to_loan` is non-bounceable too (Decision 3), and the uncapped-debt residual is accepted.

## Problem

An attacker can make the pool lose a whole loan, and with several loans in two rounds nearly the whole
pool. Reported on 2026-12-22 by Dickson Wu (who says he is from SEAL and CertiK). We reproduced it on
2026-12-23 in our own sandbox test, with the current `loan.fc` and our copy of the elector code.

1. Loan addresses are fixed by the treasury, the borrower and the round, so they are known in advance.
   An attacker deploys their own future Loan with a `top_up` and leaves it. It lives on the masterchain,
   where storage is dear, and its balance runs out. With the 2026-12 Loan code (full code, no library) its
   debt passes the 0.1 GRAM freeze limit after 8 days. A poke then freezes it. Its state still hashes to
   its address, so TON stores it back as uninit and keeps the debt.
2. The attacker wins a loan with a stake signature the elector will reject.
3. `process_loan_requests` sends `proxy_new_stake` bounceable (`treasury.fc:1814`). For a bounceable
   message the storage phase runs before the credit phase, and the credit phase does not pay an old debt.
   The Loan deploys and forwards the stake with mode 64, and the debt is still there.
4. The elector's `new_stake_error` is bounceable. Its storage phase freezes the Loan (active, debt above
   0.1 GRAM). Compute is skipped and the stake bounces back to the elector, which drops every bounced
   message (`wrappers/elector-test/elector-code.fc:607`). Nobody is credited. The coins are lost.

| Case (sandbox, 1,000,000 GRAM stake) | Result |
|---|---|
| Fresh Loan address | the stake returns to the treasury |
| Prepared address, 7 days | debt 0.0945 GRAM, below the limit: the stake returns |
| Prepared address, 8 days, bounceable (today) | Loan frozen, 999,999.9 GRAM stuck in the elector |
| Prepared address, 8 days, non-bounceable | debt paid out of the stake, the stake returns |

A variant hits honest borrowers. An outsider prepares the future Loans of regular bidders for about
1 GRAM each. Their good stakes are accepted, and the elector's bounceable 1 GRAM confirmation then freezes
each Loan. Recovery stalls until each one is unfrozen by hand. The funds are not lost, but the round is
blocked.

`proxy_recover_stake` (`treasury.fc:2043`) is also sent bounceable. It loses nothing today: a Loan that
is already frozen bounces it back to the treasury before the elector is asked. But it never pays a
Loan's debt, so the elector's answer, which carries the stake, could land on a Loan that owes more than
it can pay.

## In plain terms

Each loan goes through a small contract, the Loan, which hands the stake to the network's elector. TON
charges every contract rent for its storage. A contract that runs out of coins owes the rent, and once it
owes more than 0.1 GRAM, the next message of a certain kind freezes it.

Today the treasury sends the stake to the Loan in a "return if it fails" (bounceable) message. For that
kind of message TON collects rent before it adds the incoming coins, and it does not take old rent out of
them. So a Loan that an attacker set up a week earlier, with rent owing, still owes it after it has passed
the stake on. When the elector answers, the Loan freezes, the answer bounces back, and the elector throws
away anything that bounces. The stake is gone.

After this change the treasury sends the stake, each recovery request and the governor's manual pull as
plain (non-bounceable) messages. For those TON adds the coins first and collects the rent out of them, so whatever the Loan owes
is paid at once and the elector's answer always finds an active Loan.

For stakers and borrowers nothing else changes. Bids, fees, rates and messages stay the same. The Loan
contracts themselves do not change, so the fix covers loans of every code version from the treasury
upgrade on.

One small loss remains. A Loan an attacker deployed early and never touched again keeps owing rent, about
0.015 GRAM a day, so about 5.5 GRAM for a year of waiting, and its stake is short by that much. While the
shortfall is under the fine tolerance (about 3 GRAM on a 1M stake) the pool pays most of it through the
reward split. Above it, the borrower pays it as a fine. The attacker gains nothing from it. Behrang
accepted it for this release (see Residuals).

The main risk is small. If a Loan ever failed to run, the stake would stay inside it instead of bouncing
back to the treasury. The governor has a way to pull it out (see Decision 4). No decisions are needed
beyond the open questions below.

## Definitions

**Concepts**

- **Bounceable / non-bounceable:** a flag on a TON message. A bounceable message that fails is sent back
  to its sender. A non-bounceable one is not.
- **Storage debt** (`due_payment`): rent an account owes because its balance could not pay it.
- **Freeze limit:** `freeze_due_limit` in config params 20 and 21, 0.1 GRAM on both chains. An active
  account whose debt passes it is frozen by the storage phase. The delete limit is 1 GRAM.
- **Phase order:** a bounceable message runs storage, then credit, then compute. A non-bounceable message
  runs credit, then storage, then compute. Only a storage phase collects debt.
- **Prepared Loan:** a Loan address an attacker deployed early and let fall into debt.

## Decision

1. `process_loan_requests` sends `proxy_new_stake` non-bounceable. The credit phase runs first, so the
   storage phase pays any debt out of the stake. The Loan forwards what is left with mode 64: the storage
   fee is taken out of the message's remaining value, and in the test the stake left the Loan 0.109 GRAM
   smaller, with no action failure.
2. `recover_stakes` sends `proxy_recover_stake` non-bounceable. Each recovery attempt then pays the Loan's
   debt out of `recover_stake_fee` before the elector answers with the credit. A Loan that is already
   frozen keeps the fee, and the request stays in `recovering` as it does today when the message bounces.
   So does a Loan whose debt leaves too little of the fee for the Loan's gas and forward fee (from a little
   below `recover_stake_fee` up to that fee plus 0.1 GRAM): compute is skipped or fails and nothing
   answers. That takes about 11 to 15 days at zero balance (corrected 2026-12-29, measured at global version 18:
   a "not yet" answer stops coming from day 11, an answer with the credit from day 15). An active Loan whose debt is above the fee plus
   0.1 GRAM is frozen by the message itself. The old bounceable message froze or bounced in all these
   cases too, so nothing is worse. The repair is by hand in each case.
3. `send_message_to_loan`, the governor's repair tool, is non-bounceable too (amended 2026-12-24,
   Behrang's yes). A bounceable pull did not pay the Loan's debt: a pull to a Loan owing more than
   0.1 GRAM froze it, and one to a Loan owing just under 0.1 GRAM could leave the elector's answer to
   freeze it and be lost. Now the pull's value pays the debt first. The cost: a pull to a Loan that is
   frozen or missing no longer bounces back to the treasury's `on_bounce` (`treasury.fc:3892`); the
   pull's value stays at the Loan's address, and so does the value of a pull whose body the Loan rejects.
   That value is the governor's own attachment, so the run-book checks the Loan is active before a pull
   and reads the Loan's transaction after it: a failed pull no longer shows as a bounce at the treasury. A frozen Loan cannot be unfrozen by a pull either way, since
   the pull carries no StateInit.
4. The Loan code does not change, and neither does `loan_codes`. The flag is set by the treasury, so the
   fix covers the library-code Loans of older rounds and the 2026-12 code alike.
   - If a Loan's first compute ever failed, the stake would stay in the Loan. A test showed the account is
     still deployed and keeps the coins (exit 103, uninit to active, balance kept).
   - Such a Loan never stored the elector's address: `create_loan_data` stores `addr_none` (`utils.fc:223`)
     until `proxy_new_stake` saves it (`loan.fc:46`). So `proxy_recover_stake`, which sends to the stored
     address (`loan.fc:66`), cannot pull the stake out.
   - The repair is the governor's `send_message_to_loan` with a `proxy_new_stake` body. The Loan stores the
     elector, the elector rejects the stake, and `recover_stake_handler` relays the whole balance. An
     answer that carries at least the principal is not put back (`treasury.fc:2405`): in `held` it settles
     as an instant rejection, and in `recovering` it parks and settles with the round's batch.
   - Today such a failure bounces the stake to the treasury, whose `on_bounce` takes the coins without
     touching the round (`treasury.fc:3892`), so the round still counts the loan as staked.
   - It cannot happen on mainnet today. The treasury builds the message and prepays the gas. A borrower
     could make the Loan's parse throw with a `new_stake_msg` that is a library cell removed before
     `process_loan_requests` deploys the Loan, but TON refuses library changes from ordinary accounts from global version 15 (code 46), and
     mainnet runs version 18 (config 8, read 2026-12-24). The spec audits checked the repair against that
     trick in the sandbox, and the whole balance came back.

**Rejected alternatives**

- **A random salt in the Loan address**, so it cannot be computed days ahead. The borrower signs its
  stake message for the Loan address at bid time, so the salt would have to be fixed when the round opens.
  That would limit an attacker's head start to the length of the auction, which is enough to stop an
  8-day preparation. But it changes the Loan's data and address, `get_loan_address`, and every reader that
  computes a Loan address (borrower, fleet-borrower, poker, sdk, the explorer actions). It also needs a new
  Loan code. This change removes the cause itself, the debt surviving the deploy, and it covers the
  honest-borrower variant as well.
- **Changing the Loan code now** (a reserve, self-destruction at the end): both need a new Loan code and a
  migrator, which would slow a fix that should ship within a day. They come in a second spec (Out of
  scope).
- **A top-up to every bidder's Loan before each decide** as a stopgap: declined on 2026-12-24, since the
  fix ships before the earliest possible attack (about 2026-12-30 for a preparation started at the push on
  2026-12-22).

**Residuals**

- An untouched prepared Loan's debt has no cap, about 0.015 GRAM a day (full code), and the deploy pays
  it out of the stake. Under the fine tolerance (2 GRAM + 1 per million of stake, `treasury.fc` near 2647)
  the pool bears about 97% of it through the reward split (at the 1799/65535 borrower share the tests use);
  above it, the fine charge moves it onto the borrower and the pool is made whole. The spec audit's worst case (every bidder's Loan prepared for every round) is about 17 GRAM of
  stakers' reward a round. Status: accepted by Behrang for this release (2026-12-24). The fix belongs to the second Loan spec: the
  Loan reports the value it forwarded, so the treasury can charge the shortfall to the borrower.
- A governor pull to a frozen or missing Loan leaves the pull's value at the Loan's address (Decision 3).
  Only the governor can cause it, with its own coins.
- A liveness case that needs the governor's repair, as today: a round stuck in recovering long enough for a
  Loan's debt to use up `recover_stake_fee` (about 11 to 15 days at zero balance; the request then gets no
  answer) or to freeze the Loan (about 26 days). An honest Loan holding the 1 GRAM confirmation reaches this
  only after about 77 days. (The first two limits were 19 and 87 days here until 2026-12-29: they left out the
  Loan's own gas and forward fees. The stake stays safe in the elector in every case.)

## Changes

- `contracts/treasury.fc`: `send_msg(true, loan, ...)` becomes `send_msg(false, ...)` at the
  `proxy_new_stake` send in `process_loan_requests`, at the `proxy_recover_stake` send in
  `recover_stakes` and at the send in `send_message_to_loan`, each with a comment that gives the reason
  and points here.
- `tests/LoanFreeze.spec.ts` (new): the cases under Acceptance criteria, through the real treasury flow.
- `tests/fixtures/elector-live-code.boc` (new): the mainnet elector's code, read from the chain, with its
  hash checked in the test.
- `docs/architecture.md`: a short section on the Loan's storage debt, the two message flags and why.
- `CHANGELOG.md`: one entry.

`contracts/schema.tlb`, `docs/integration.md` and the graphs do not change: the bodies are the same, and
the graphs do not show bounce flags.

## Invariants

- The stake reaches the elector less only the Loan's gas, the forward fee and any debt it owed. The
  treasury's books (`total_staked`, `staked`, `recovering`, the participation state) are the same as
  today, because only the flag changes.
- After any of the three treasury messages, a Loan that sends to the elector owes nothing. The credit phase runs
  first and the storage phase takes the whole debt out of the balance. If it cannot, the balance is zero,
  there is no gas, and nothing is sent. The elector answers within seconds, so the answer never meets a
  Loan owing more than 0.1 GRAM. This does not depend on the elector's 1 GRAM confirmation, which `distribute`
  always asks for (it replaces query id 0 with `cur_lt`, `treasury.fc:1273`) and which pays about 68 days
  of the full-code Loan's storage.
- The participation state machine, deposit and unstake fairness and the exchange-rate identity are not
  touched.

## Compatibility

- No change to stored data in the treasury, wallet, parent or any participation, so the upgrade is
  `upgrade_code` alone, with no migrator.
- Rounds in flight: their Loans get a non-bounceable `proxy_recover_stake` (and pull). Both Loan codes route by op
  and look only at the bounced bit (`loan.fc:124`), so they treat it as today.
- Readers: the explorer actions (`opentonapi/pkg/bath/hipo_loans.go`) match these two messages by opcode,
  not by bounce flag. No sibling repo was found to depend on the flag (searched 2026-12-24). Re-check
  before the deploy.
- Rollout: an emergency treasury upgrade carrying this change only, on 2026-12-24 or 2026-12-25. At
  upgrade time, the Loans of the rounds in flight are read from the chain for a storage debt; any found
  get a non-bounceable `top_up` before their recovery (with Behrang's go, since it is a mainnet send).

## Acceptance criteria

- [x] A prepared Loan of the 2026-12 code (8 days of debt) whose borrower wins with a bad signature: after
      `participate_in_election`, the stake is back in the treasury, no bounced message reaches the elector,
      and the Loan is active (`tests/LoanFreeze.spec.ts`).
- [x] The same with a library-code Loan prepared for 40 days, the older code still in `loan_codes`
      (`tests/LoanFreeze.spec.ts`).
- [x] An honest borrower whose Loan an outsider prepared: the stake is accepted, the 1 GRAM confirmation
      does not freeze the Loan, and the round recovers in full with the usual settlement
      (`tests/LoanFreeze.spec.ts`).
- [x] A staked Loan left with no balance until its debt is above 0.05 GRAM: the next `proxy_recover_stake`
      leaves it with no debt, and the elector's answer settles the loan (`tests/LoanFreeze.spec.ts`).
- [x] A Loan whose first compute failed: the governor's `send_message_to_loan` with a `proxy_new_stake`
      body brings its whole balance back to the treasury, and the round settles the loan; the test names
      the round's state (`tests/LoanFreeze.spec.ts`).
- [x] These tests run against the live elector code from `tests/fixtures/elector-live-code.boc`, code hash
      `6217f872c99fafcb870f2c11a362f59339be95095f70d00b9cff2f6dcd69d3dd` (fetched 2026-12-24 from toncenter
      and tonapi, which agreed); the test checks the hash.
- [x] A staked Loan left with no balance for 8 days, untouched, so its debt is above the freeze limit:
      the governor's `send_message_to_loan` with a `proxy_recover_stake` body pays the debt, the Loan stays
      active, and the elector's answer settles the loan in `held` (`tests/LoanFreeze.spec.ts`).
- [x] Switching any of the three sends back to bounceable makes its test fail. Shown once by a mutation run in a
      scratch copy of the repo (no commit was asked for, so not by commit and revert). Result: `proxy_new_stake`
      bounceable fails 3 tests, `proxy_recover_stake` 1, `send_message_to_loan` 1 (the code review repeated
      all three with the same result).
- [x] `npm run check` passes, `MaxGas.spec.ts` and `MinGas.spec.ts` included (2026-12-24: 33 suites, 445 tests).
- [x] The sibling repos are searched again for a dependency on the bounce flag of these two messages, with
      none found or each one listed. Searched 2026-12-24 after the third flag: opentonapi
      (`pkg/bath/hipo_loans.go`) matches by opcode, its one bounce check is on a refused loan request; the
      shelved Dune query filters on the bounced bit, which these sends do not change; jackpot has test
      copies of the wrappers only; operation and runbook mention the pull in prose. None depends on it.
- [x] `docs/architecture.md` and `CHANGELOG.md` updated.
- [x] At upgrade time, the Loans of the rounds in flight are read from the chain for storage debt, and the
      result is recorded in `docs/deployments.md`.

## Out of scope

- The Loan code changes, in a second spec: a small reserve kept in the Loan, and self-destruction once its
  stake is recovered (Behrang, 2026-12-24). Self-destruction must come only after an answer that carries
  the credit, never after a "not yet" answer. After a "not yet" answer the treasury's put-back `top_up`
  would recreate the address as an empty uninit account, which a later `proxy_recover_stake` (no StateInit)
  cannot run.
- In the same second spec (Behrang, 2026-12-24): a way for the treasury to withdraw anything left in a
  Loan, even after the Loan has destroyed itself. A destroyed address that receives coins is an empty
  uninit account, so the treasury must be able to redeploy it, with the StateInit it already computes
  in `create_loan_address`, carrying a withdraw op that sends the whole balance back and destroys the Loan
  again.
- The random salt (Rejected alternatives).
- The independent review of bounce and phase handling across all contracts, after this fix is deployed.
- The Librarian's balance, which lasts until about November 2027.
- The bounty and the reply to the reporter.

## Open questions

1. A random salt in the Loan address. Options: drop it; or keep it for the second Loan spec as extra
   defence. Recommendation: drop it. This change removes the cause, and the salt changes every reader.
2. Self-destruction in the second spec, or also now? Options: second spec, with the reserve; or now, which
   needs a new Loan code and a migrator. Recommendation: second spec, so today's fix stays one treasury
   change.
