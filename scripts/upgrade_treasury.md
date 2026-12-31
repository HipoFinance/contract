# Upgrade Treasury

## How migrations work

A storage migration no longer gets pasted into `upgrade_data` and then reset with a second
deploy. It travels inside the upgrade message as `migrate_code`, and the treasury blesses
that cell and executes it once, in the same transaction, before its own `load_data()` and
governor check run. So there is **one** signed transaction, nothing one-off is ever stored on
chain, and the released code hash stays the hash of the plain contract.

**A migrator is code, not data. It runs with the treasury's full authority.** That is no more
power than the `new_code` in any upgrade already has — that code's `upgrade_data` runs under
`set_c3` and can do anything — but it moves the one-off logic out of the reviewed, hash-published
code release and into a message field. So:

- publish the **migrator hash alongside the code hash**, and have every signer read the migrator
  source, not just the code hash;
- `upgradeCode.ts` prints the migrator source in full and demands its hash typed back before it
  will send, so this cannot be skipped by scrolling.

### The dry run

Before asking for any confirmation, `upgradeCode.ts` fetches the treasury's **actual code and
storage from the network**, replays the entire upgrade against them in a local sandbox, and prints
a field-level diff of what would change:

```
  code hash   966d5606af61ec8f -> ee2b6f02d1ae9fd8
  data hash   316841b16867dd41 -> 3d6a8e2033a69abd
  data size   450 bits / 3 refs -> 454 bits / 3 refs

  STATE DIFF: 1 field(s) would change.

    deficit  - absent (getter not in this code)
             + 0
```

So the operator approves observed behaviour on real state, not a description of intent. An
unintended change is a visible line rather than a discovery after the fact.

The dry run sends the same upgrade message the script will send, return address included, and judges
only the treasury's own transaction for it. It fails unless that transaction has no skipped action and
exactly one outgoing message, the gas excess (op `gas_excess`) to the governor, carrying at most the
value the upgrade message brought, and unless the treasury's balance does not fall (beyond 0.01 GRAM of
storage fees). An upgrade whose refund would be silently dropped (as with `addr_none` on 2026-11-28),
or whose new code would send the treasury's own balance to the governor, is refused.

If the dry run fails, the script aborts without offering to send. That also catches the mistake
most likely to actually happen — **forgetting the migrator**, which leaves the new code reading a
layout one field short:

```
  RESULT: upgrade would FAIL with exit code 9
  Nothing would change on chain: the treasury would stay on its current code
  with its current data. Do not send this upgrade.
```

The diff compares every field `get_treasury_state` exposes, plus the deficit, the exchange rate,
and the storage cell's hash and size. It does **not** compare the _contents_ of `participations`,
`loan_codes`, `collection_codes`, `bill_codes` or `old_parents` — only their entry counts, since
migrations move them as opaque refs. The printed output says so too.

### What is and is not guaranteed on failure

**Provided the migrator contains no `COMMIT` and no `SETCODE`**, any failure — an unparseable
result, a governor that no longer matches, out of gas, an infinite loop, junk left on the stack —
exits non-zero, discards `c4` and `c5`, and leaves the treasury on its **old code with its old
data**. `set_code` is an action, so it never takes effect. This is measured, not assumed.

Those two preconditions are not decoration:

- **`COMMIT`** locks in `c4` and the already-queued `set_code`, making every check afterwards
  decorative. A migrator that commits and then writes an unparseable cell leaves the treasury on
  the new code with storage `load_data()` cannot read — and `recv_internal` loads data before
  dispatch, so **no further `upgrade_code` can ever be received. That is unrecoverable.**
- **`SETCODE`** is appended after the `set_code` that `upgrade_code` queued, and the last action
  wins, so a migrator could redirect the treasury to code the upgrade message never named.

**Absent is the only way to say "no migration".** Anything present is executed, and anything that is
not a migrator throws and reverts. An empty cell is deliberately _not_ accepted as a second way to
mean nothing: tolerating it would let a value-only migration — one that changes numbers without
changing the layout, as dead-shares did — skip silently while the upgrade reported success, because
`load_data()` would parse the unmigrated cell perfectly well. Older revisions of `upgradeCode.ts`
sent an empty cell unconditionally, so an upgrade driven by one of those will fail; update the script
rather than working around it.

Both are enforced mechanically by `tests/TreasuryMigration.spec.ts`, which also asserts the
migrator compiles to exactly two method ids, `0` and `0x6d67`. That second rule matters because
**`EXECUTE` does not set `c3`** — `c3` still holds the treasury's own code while a migrator runs,
so a non-inlined function in a migrator compiles to `CALLDICT` and would dispatch into the
_treasury's_ dictionary. Two method ids means fully inlined, which makes that impossible.

The post-migration check proves the result **parses** under the new layout and still names the
same governor. It does **not** validate accounting: a migrator that writes a wrong `total_coins`
will be accepted. That is deliberate — migrations sometimes need to change those values, as the
dead-shares migration did — but do not mistake the check for an accounting guarantee.

### The parent does not run migrators

`migrate_code` is named that way throughout `treasury.fc`, including in `proxy_upgrade_code`, which
forwards an upgrade to another contract. **`parent.fc` has not been given this mechanism.** It still
carries the plain template, which ignores the cell entirely, so a migrator proxied to the parent is
**silently dropped rather than executed**.

That fails safe in the case that matters: a parent migration that was needed and did not run leaves
the new code reading the old layout, `load_data()` throws, and the upgrade reverts whole. The bad
case is a migrator meant to do something other than change the layout — it would be dropped without
a word while the upgrade reported success.

**Do not proxy a migrator to the parent until `parent.fc` runs one.** That is not queued work: an
in-place parent upgrade is not planned, and the expected route for a new parent is to deploy a fresh
one that replaces this contract rather than to migrate it. If that plan ever changes, give
`parent.fc` the treasury's `run_migrator` and the same null-and-empty guard first — at the same time
as the deploy that frees its code hash to move — and only then proxy anything to it.

**Replacing the parent breaks explorer display until upstream ships a matching release.** Since the
2026-08 explorer work, TON's trace classifiers recognize Hipo by address, and the parent's is
hardcoded in them — in `tonkeeper/opentonapi`'s `pkg/references` above all. It is not only a label:
the hGRAM ops are public and name the holder they credit, so the classifiers check that a message
came from the parent before they will report hGRAM moving. A `set_parent` therefore stops stakes and
unstakes being recognized on tonviewer and in Tonkeeper, silently, until a PR lands upstream *and*
is released. Sequence it as part of the change rather than as a follow-up, and see
`docs/specs/2026-08-04-explorer-actions.md` for the affected repos.

### Writing one

Put it in `wrappers/upgrade-code-test/`, entered at `method_id(0x6d67)`, plain FunC with no `asm`,
and let it carry whatever constants it needs in its own source. Parse the old layout by hand
rather than through a helper: by the time it runs, `set_c3` has already happened, so the
treasury's `load_data()` is the **new** parser and would misread the old cell. End that parse with
`end_parse()` — that is what makes a second run throw and revert instead of corrupting.

## After every upgrade: publish the source

Once the new code is on chain, run `npm run verify` from the commit that was deployed. It checks
that the treasury and the parent run this build, and publishes the source of any code hash that
verifier.ton.org does not list yet, paying its testnet fee from a wallet of its own. The header of
`tools/verify.ts` covers setup: the wallet, and the FunC version the verifier compiles with.
Verification is per code hash, so every upgrade needs it again; code already listed costs nothing.

Then add the deploy to [`docs/deployments.md`](../docs/deployments.md): time, git hash, the
transaction that started it and the code hash, all from the chain. That page replaces the
`@hipo_deploy` Telegram channel.

## The Postponed Unstake Release

> **Already performed on mainnet, 2026-12-31 11:56:53 UTC** (code hash `5eb93420…`, source verified). Spec
> `docs/specs/2026-12-29-postponed-unstake-fee-and-round-limit.md`. Treasury code only: no migrator, no change in
> storage, messages or getters.

A deferred unstake is postponed to a later round only when its bill can pay for that and for its end. Otherwise the
owner gets the hGRAM back.

### Before sending

1. **No participation is `distributing`**, or `upgrade_code` is refused with exit 111.
2. **`total_unstaking` is 0**, or no waiting bill was postponed twice before. Such a bill may already be too poor to
   reach the treasury, and the new code cannot help it.
3. **The order comes from the governor multisig.** On 2026-12-31 the first order was made in another multisig of the
   team. The treasury refused it with exit 103 and nothing changed.
4. **Dry run.** `scripts/upgradeCode.ts`, with `migratorName` `null`, must report no change in state.

### After it lands

1. The code hash matches, and the source is verified (`npm run verify`).
2. `showState.ts` reads the same state as before.

### Rolling back

Send the previous code with `upgrade_code`, with no migrator. Waiting bills stay valid, and the old fault is back.

## The Revision Fee and Firm Rates Release

> **Already performed on mainnet, 2026-12-30 16:56:22 UTC** (code hash `ae42bacd…`, source verified). Spec
> `docs/specs/2026-12-26-revision-fee-and-firm-rates.md`. Treasury code only: no migrator, no change in
> storage, messages or getters.

A revision pays its own gas and the seconds it adds to the close, not another request fee. It may never lower
its seat fee rate, and in the last 15 minutes before the close it must raise it by at least 1 GRAM per million.

### Before sending

1. **Borrowers first.** The releases of `fleet-borrower` and `borrower` that send no lower rate, and no raise
   under the step near the close, are out and run on our hosts. Outside borrowers have been told. Software that
   breaks the rules gets exit 201 and its standing bid stays.
2. **No standing bid that can still be revised.** A borrower that bid high under the old rules could not come
   back down under the new ones. Upgrade after the close (`get_auction_close` for the next round), or before the
   first bid of the next round. The order runs when the last signer signs, so check it again just before the
   last signature.
3. **No participation is `distributing`**, or `upgrade_code` is refused with exit 111.
4. **The request fee rises by 11,000 gas**, 0.0007 GRAM (`gas::request_loan` 70,000 to 81,000). Borrowers read
   it live. A fee prepaid before the upgrade is released at the new size, so `total_request_fees` drops 0.0007 GRAM
   too much for each such request, and stays that much too low until the counter next reaches 0, where the
   subtraction stops. Until then the treasury holds back that much less from lending and instant unstakes: 0.007
   GRAM for ten such requests, against a separate storage reserve of 10 GRAM.
5. **Dry run.** `scripts/upgradeCode.ts`, with `migratorName` `null`, replays the upgrade against live state and
   must report ok with no change in state.

### After it lands

1. The code hash matches, and the source is verified (`npm run verify`).
2. `showState.ts` reads the same state as before.
3. At the first revision of the next round, the collateral grows by what was attached less about 0.02 GRAM, and
   `total_request_fees` does not move.

### Rolling back

Send the previous code with `upgrade_code`, with no migrator. Standing requests stay valid. The old code takes
the whole request fee from a revision again and lets it lower its rate until the last window.

## The Recovery Release

> **Already performed on mainnet, 2026-12-23 08:50:13 UTC** (code hash `4a3e7b3b…`, source verified with
> `npm run verify`), from `bd1bec3c…` (the December 2026 bundle, live since 2026-12-16). Spec
> `docs/specs/2026-12-16-recovery-retry-and-governance-guards.md`.
>
> One governor order with the migrator `AddLoanCode202612` and nothing else (tx `3fac673a…`, exit 0). Checked
> after it landed: the getter returns 39 values; index 30 read 0 and index 29 700,000; index 34, the pool floor
> from the measured rates, read 617,169 (indices 35 and 36: 634,589 and 626,116); `loan_codes` holds the old
> library entry at key 0 and the new loan code `ebf8672f…` (full code) at key 1798065929, so round 1798065928,
> which had one bid, kept the old code and rounds from 1798131464 take the new one; rounds 1797934856 (held),
> 1798000392 (validating) and 1798065928 (open) were unchanged. The governor set the loan limits to 700,000 and
> 3,000,000 at 09:32:41 (tx `88b80eae…`), while bids were open. `migratorName` was set back to `null`.
> The rollback window ended when round 1798065928 started, 22:45:28 the same day.
>
> The steps below are the plan as written before the upgrade. It puts back a "not yet" answer from
> the elector, settles a round's loans in one batch and charges a fine to the borrower that earned it,
> adds a stored maximum stake (`set_loan_limits` replaces `set_min_loan`), makes `retry_burn_all`
> governor only, and refuses `upgrade_code` while a round is `distributing`. The source was pushed before the
> upgrade (d99b494, 2026-12-22), on the owner's word.

The treasury's own storage layout does not change. The new code reads the live storage as it is, and the only
data migration is one new entry in `loan_codes`. A participation record grows by an optional 64-bit
`reference_yield` after the pricing tail the first time the new code writes it, so every parser of the record
must accept it first (see "`poker` first" below).

### The migrator `AddLoanCode202612`

`wrappers/upgrade-code-test/add_loan_code_2026_12.fc`, set as `migratorName` in `scripts/upgradeCode.ts`
(`upgrade-code-test/AddLoanCode202612`). It throws `0xa101` while any participation is `distributing`, and
`0xa106` while no participation has a `round_since` at or after now (see *Before sending*, step 9), and
`0xa108` when the newest `loan_codes` entry already is the new loan code (the migrator ran before; a second
entry would survive the rollback migrator, which removes only the newest). Then it
adds the new loan code (`loan_code_2026_12.fc`, which reports the elector value) to `loan_codes` and changes
nothing else. The key is the first `round_since` past every existing round and past now. A round that already
exists keeps the code its borrowers signed their stake messages for, since a new code would give a new loan
address and the elector would refuse every stake. Those rounds settle with no fine charge, as a loan of an
older code does. Rounds created after the upgrade start after now and take the new code. This is also the
guard the live code lacks: it has no check of its own for an upgrade inside a decide chain, so the migrator
carries it for this upgrade, and the new code's own guard protects the ones after.

### Before sending

**`poker` first.** Both poker instances must run a build that accepts the `reference_yield` tail (the poker
change of 2026-12-22, after `38ef06d`), with its pin moved in `operation`. The live `38ef06d` refuses the
longer record ("64 bits left unread": checked by feeding it a record packed as d99b494 packs it), which puts it
in blind mode at the first record the new code writes: it fires guessed externals and turns its halt guard
off for two hours. The new parser reads both layouts, so it can go out any time before the upgrade, and a
rollback (its migrator strips the tail) needs no poker change. gauge (`schema.Participation`) and the sdk
(`Treasury.ts`) stop reading after `stake_held_until`, so the tail does not affect them; the explorer's parser
(opentonapi) was not checked.

1. **Getter index 30 reads 0.** `scripts/showState.ts` shows it. The slot held the retired `stake_cap_floor`,
   and the new code reads it as the maximum stake, so a non-zero value would become a limit on every bid at
   the upgrade. Mainnet read 0 on 2026-12-19. Check again before the first signature.
2. **The measured rates are not 0.** Indices 35 and 36 of `get_treasury_state` (`last_measured_rate` and
   `previous_measured_rate`) must both be non-zero. The pool floor of this release is worked out from them
   (index 34 now returns it), and with both at 0 the floor is 0 and the pricing rate is 0. Both migrators leave
   the two rates as they are. A fresh treasury or a testnet has no history, so this holds on mainnet only.
3. **Readers first.** Every reader that computes the stake ceiling from index 29 must read index 30 before any
   limit is set: fleet-borrower (`StakeCeiling`, `seat.go`), the public borrower (`limits.go`, and
   `floors.go`, which still reads index 30 as the old `stake_cap_floor` and would raise a borrower's own
   cap to it), gauge, the sdk, poker if it shows the ceiling, and the website (the auctions page and the
   playbook's fit calculator). The upgrade itself does not need them, because index 30 reads 0 and the
   ceiling does not change until a limit is set. Outside operators of the public borrower cannot be made to
   update; until they do, a bid of theirs over the stored maximum is refused.
   The pool floor readers change too. Index 34 is `ceil(max(index 35, index 36) × (65535 − reward share) /
   65535)`, and a request's `min_payment` is `ceil(index 34 × loan / 10^9)`, which moves when a round settles
   (up to 25% higher or 10% lower) while bids are open; a standing bid keeps the value it was placed with.
   fleet-borrower (`borrower/seat.go` `PoolFloor`, `seatdecide.go` `MinPayment` equality) and the public
   borrower (`seatauction.go` `PoolFloorFor`, `request.go` `Unchanged`) must treat a `min_payment` change after
   a settlement as no reason to resend. `scripts/setDepositPricing.ts` refuses, without its force flag, a rate
   of 0 or one outside 90% to 125% of the current maximum, because it now moves every bid's floor. The sdk and
   the website label index 34 as the pool floor derived from the measured rates, and know `set_min_loan` and
   `set_auction_floors_v2` as retired (exit 107).
4. **No participation is `distributing`.** The migrator refuses otherwise, a round left `distributing` past
   its `round_since` included (the new code's own guard exempts such a round, this migrator does not). Check
   it before the first signature, so the last signer does not meet the refusal. After the upgrade the code's
   own guard does not cover `distribute`'s too-late branch, so keep this check in later run-books.
5. **Alerts and parsers.** Check that no alert watches `total_borrowers_stake`, which rises while answers are
   parked. Tell the explorer actions parser (opentonapi) about the trailing `elector_value` of
   `recover_stake_result`. The poker README and the run-book page `TreasuryRoundBurnWaiting` name the halter
   for `retry_burn_all`, and `TreasuryRoundStuck` needs the steps `retry_recover_stakes`,
   `settle_lost_loans` and `retry_settle_parked`: update them with the release. Add an alert (gauge or poker)
   when the measured rate (index 35) falls two settlements in a row, or more than 15% over a few settlements,
   with a run-book page whose response is the governor's `setDepositPricing.ts` reset: a fined monopoly of
   Hipo's elected seats can otherwise lower the floor 10% a settlement (accepted 2026-12-22).
6. **The request fee rises.** `gas::recover_stake_result` goes from 66,000 to 100,000, so `request_loan_fee`
   rises by 34,000 gas, at most about 14 mGRAM at 400 nanoGRAM per gas. Both borrowers read it live.
7. **Dry run.** `scripts/upgradeCode.ts` replays the upgrade against live state and must report ok. The only
   state change should be one more entry in `loan_codes`.
8. **Keep the last signature away from a round's close and from `participate_since`**, as for every upgrade.
9. **Upgrade only while the next round already has a participation** (`showState.ts` lists it, with at least
   one bid), and not in the second that round starts. The migrator keys the new loan code past every existing round, so the next round then keeps the
   old code. Without one the key would be now, the next round would take the new code, and a bid for it
   signed before the upgrade, against the old code's loan address, would be rejected by the elector and
   charged the pool floor. The migrator refuses with `0xa106` in that case, and also when the latest round
   starts in the upgrade's own second.
   This also sets the rollback window: from the upgrade until that round starts.
10. **The retry is paid by its sender from this release.** `retry_recover_stakes` must carry
   `get_retry_recover_stakes_fee(round_since)` or is refused with exit 101. Use `scripts/retryRecoverStakes.ts`,
   which reads it and attaches it plus 0.05 GRAM; the halter's wallet needs about 0.3 GRAM per loan of the
   round plus 0.4 GRAM.

### Sending

One upgrade order with the migrator, and nothing else in it. The limits come afterwards, in the order under
*After it lands*.

### After it lands

1. The code hash matches, and the source is verified (`npm run verify`). Set `migratorName` in
   `scripts/upgradeCode.ts` back to `null`.
2. `get_treasury_state` returns 39 values, index 30 reads 0, and the ceiling is the live 3,150,000. The
   `loan_codes` dictionary has the new entry, keyed by the first round after the upgrade.
3. **Order of the limits: readers updated first, then the limits.** Send `set_loan_limits` with
   `scripts/setLoanLimits.ts` as a governor order (the multisig; the halter is refused), first range 700,000 to
   3,000,000, while bids are open: a change of either limit is refused with exit 113 from a round's close
   until it starts. Index 29 then reads 700,000 and index 30 reads 3,000,000. There is no op for the pool
   floor: it follows the measured rates, and index 34 shows it (about 615 GRAM per million lent at the rates of
   2026-12-21, and 617.169 from the chain on 2026-12-22: last measured rate 634,589, reward share 1,799). `set_auction_floors_v2` is refused with exit 107 like the older `set_auction_floors`.
4. Review the range weekly. A loan is fully elected while the smallest elected validator has at least the
   maximum stake divided by 4.5 (about 667,000 at 3,000,000). Raise the minimum only before the round's first
   bid. An order prepared earlier carries its own limits, so read indices 29 and 30 again before its last
   signature.
5. After the first round settles under the new code, check one batch: every loan settled once,
   `loan_result` arrived at the batch, and the surplus rose by the leftovers of `recover_stake_fee`.

**The pool floor is no longer the governor's to set.** It follows the measured rates, and the December 2026
bundle's operating rule (never set the pool floor near 0) no longer applies. An unelected loan is measured only
when its share of the reward passes its `min_payment`, so a gift to its contract still costs about the floor.

### Rollback window (owner decision 2026-12-20)

The live code `bd1bec3c…` cannot read a new loan's `recover_stake_result` (its `end_parse` fails on the
trailing `elector_value`, exit 9, and the round's payout is stuck), and it does not see answers parked in
`accrued`. Its `find_code` would also keep giving every round from the new key on the new loan code, so the
extra `loan_codes` entry must go. **The rollback migrator `upgrade-code-test/RemoveLoanCode202612` is
mandatory.**

`wrappers/upgrade-code-test/remove_loan_code_2026_12.fc` removes the newest `loan_codes` entry, only when it is
the new loan code, and strips the reference yield's 64-bit tail from every participation record that has it (the
live code's unpack ends right after the pricing tail). It changes nothing else. It refuses with:

- `0xa101` while any participation is `distributing`;
- `0xa102` while a round keyed at or after the new code's first round is past bidding or has a standing bid.
  Those borrowers signed their stake messages for a new-code address; after a rollback the elector would
  reject the stakes, and the live code charges an instant rejection the pool floor, the burn floor and the
  seat fee;
- `0xa103` while a recovering round has a parked answer (`accrued` not empty);
- `0xa104` while a recovering round has a loan in `staked`: a put-back loan, which the live code would book as
  a loss. It also shows for a moment inside a `recover_stakes` chain; send the order again later;
- `0xa105` when the newest entry is not the new loan code, which is what a second run meets;
- `0xa107` while the round open for bids (config 34's `utime_until`) is at or after the new code's first
  round. A bid for it may be in flight, signed for the new-code address, before any participation shows it;
- `0xa109` when a participation record has bits past its pricing tail that are not exactly the 64 bits of the
  reference yield.

**The rollback brings back the stored pool floor.** The new code never reads the top 24 bits of
`auction_floors` and `set_loan_limits` keeps them, so after a rollback to `bd1bec3c…` the pool floor is the
570,000 the multisig last set. It is a governor constant there again: compare it with the network's yield
(index 34 of the new code, or the measured rates) and send `set_auction_floors_v2` with the value you want. Both
migrators leave the measured rates alone, so a later roll forward finds them.

So a rollback is possible **from the upgrade until the round that existed at the upgrade starts** (about 18
hours at most), and not while a batch runs or a loan is put back. The first
decide after the upgrade is of the round that already existed, whose loans use the old code, so it does not
end the window. After that, fix forward with a new upgrade. A rollback build that reads both was declined:
more code to audit, for a short window.

- **Build it from the old source.** `scripts/upgradeCode.ts` compiles the `contracts/` that are checked out.
  Put the `contracts/` of the commit that builds `bd1bec3c…` in the tree (HEAD before this release; the test
  fixture `tests/fixtures/treasury-bd1bec3c-code.boc` is that build), keep `wrappers/upgrade-code-test/` from
  this release for the migrator, and set `migratorName` to `upgrade-code-test/RemoveLoanCode202612`. Check
  that the script prints the code hash `bd1bec3cca450337…` before anyone signs, and that the dry run reports
  ok: the only change is one fewer entry in `loan_codes`.
- The live code refuses `set_loan_limits` (an unknown op) and reads the stored maximum at index 30 as the old
  `stake_cap_floor`, which nothing reads. A set maximum stops applying, so the ceiling is back to 4.5 times the
  minimum.
- The live code's `retry_recover_stakes` needs no payment again and pays the sends from the balance.
- **Restart `fleet-borrower` on both hosts** after a rollback lands, as for the bundle's rollback.

## The December 2026 Bundle

> **Already performed on mainnet, 2026-12-16 09:19:58 UTC** (code hash `bd1bec3c…`, source verified),
> from `7cc86109…` (the seat fee auction, live since 2026-12-11). Three specs, one upgrade:
> `docs/specs/2026-12-12-loan-size-limits.md`,
> `docs/specs/2026-12-12-leftover-top-up-share-only.md` and
> `docs/specs/2026-12-12-deposit-price-from-recent-rewards.md`. The rollback migrator `StripBundle202612`
> stays in the repo.
>
> The order carried only the upgrade. `set_assumed_fine` and `set_deposit_pricing` were not sent: the
> assumed fine stayed 0 (top-ups on), which was safe because the live code had accepted no bids for the
> upgrade round, and both measured rates started at 0, so rounds price at the grossed floor until
> rounds settle under the new code. The halter raised the minimum loan to 700,000 with `set_min_loan`
> (2026-12-16 11:09:43 UTC) in place of the second order, so index 30 keeps 2,500,000 until the next
> `set_auction_floors_v2`. The steps below are the plan as written before the upgrade.

The new code reads the live storage as it is: `loan_config`'s two new blocks (the measured rates and the
margin, then the assumed fine) and each participation's tail are optional and read as absent. So the
upgrade rewrites nothing, and the storage layout does not change.

### The migrator `GuardNotDistributing`

`wrappers/upgrade-code-test/guard_not_distributing.fc`, set as `migratorName` in `scripts/upgradeCode.ts`
(`upgrade-code-test/GuardNotDistributing`). It throws `0xa101` while any participation is `distributing`
and changes nothing else: it never calls `set_data`. A decide chain must not straddle a code change, since
a round would be priced and given room under two sets of rules. A refused order is resent after the round
leaves `distributing`, which takes seconds.

### Before sending

1. **Borrowers and readers first.** `fleet-borrower`, the public borrower, gauge (the 39-value count, the
   new alerts and the labels of indices 29 and 30), poker, sdk, mcp, website, jackpot and the explorer
   actions each need a release before or with the upgrade; the list and what to check are in *Changing the
   shape of a getter*. The tuple grows from 35 to 39 values and the participation records in it grow.
   `fleet-borrower` f6dbfb7 (on both hosts since 2026-12-15) and the public borrower v3.1.0 switch to
   limits mode by themselves when they read 39 values: no headroom, no config change. Both also drop any
   shrink they send after a round's close: from
   this release nothing lands after the close, so a late shrink is refused with 201 and bounced. The
   treasury lends a loan that late withdrawals made too large its remainder at decide (the tail fill).
   (`docs/specs/2026-12-14-close-ends-revisions-and-halter-min-loan.md`.)
   `request_loan_fee` rises by 40,000 gas per request against the live code (at most about 16 mGRAM at 400
   nanoGRAM per gas): `gas::request_loan` 51000 → 70000, and the bundle's raises of participate, decide, process,
   `vset_changed` (counted twice), `recover_stakes` and `recover_stake_result`. Both borrowers read it live from
   `get_treasury_fees`, so nothing needs a config change.
2. **No participation is `distributing`.** The migrator refuses otherwise. Check it before the first
   signature, so the last signer does not meet the refusal.
3. **Config 17 and the minimum loan.** Read config 17 (`min_stake`, `max_stake`, `max_stake_factor`).
   At a minimum loan of 700,000, the stake ceiling min(700,000 × max_stake_factor / 65536, max_stake) must
   be at least `min_stake` + 1 GRAM (on mainnet 3,150,000 against 300,000). Check that the lowest stake a
   newcomer could be elected with (the electable line) is still under 700,000 and by a margin, not above it
   (675,000 for election 1797213960), and that 700,000 is below the smallest elected stake (839,046 then).
   Look for standing requests whose loan plus collateral is above the ceiling: they are lent as usual,
   possibly past the elector's limit.
4. **Config 40 is absent**, with no proposal for it pending. Else seed the assumed fine first.
5. **Dry run.** `scripts/upgradeCode.ts` replays the upgrade against live state. It must report ok.
6. **The rates.** Work out the last two settled rounds' measured rates off-chain (the run-book names the
   source), and check them with `scripts/setDepositPricing.ts`'s guard before they go into the order.

### Sending: one batch, in this order

All three in one multisig order, so nothing from the governor comes between, and away from an election
window (the last signature must not land near `participate_since`):

1. **The upgrade**, with `GuardNotDistributing`.
2. **`set_assumed_fine(2^32 − 1)`**: top-ups are off for the upgrade round. Requests accepted by the live
   code were never checked for the signed `max_factor`, and decide no longer reads it, so a low-factor one
   could take a top-up the elector hands back unearned. They all belong to the upgrade round. The cost is
   that round's leftover idling for one round (about 11.8k in the first seat-mode round).
3. **`set_deposit_pricing`**: the two measured rates from the last two settled rounds, no margin (the
   default 1311, 2%, stands). Until it lands the rounds price at the floor, as before. The rates are fixed
   when the order is proposed, so work them out again just before the last signature, and keep that
   signature away from a round's settlement: a round that settles under the new code before this message
   lands has its measured rate overwritten by the stale pair.

**Keep the upgrade away from a round's close.** If it lands between a round's close and
`participate_since`, the new code refuses every revision at once (201), so a borrower that would have
revised in that stretch cannot. Time it outside that window, as the earlier soft close release asked.

Messages from one sender to one destination arrive in order. If the upgrade is refused, the old code
rejects `set_assumed_fine` and `set_deposit_pricing` (ops it does not handle) with no effect.

`set_auction_floors_v2(585938, 700000, 0)` is not in this order. The live minimum loan is 680,000; the
second order raises it to 700,000 and clears the retired slot, which still holds the old `stake_cap_floor`
2,500,000 (nothing reads it, but the getter shows it at index 30). The old code accepts this setter too and reads the 0 as
no cap floor, so if it rode in the batch and the upgrade were refused, the leftover could go unlent until
the setter was sent again with 2,500,000. Send it in a second order once the new code hash is confirmed.
It raises the minimum, so it lands only while bids are open: from a round's close until the next round
starts the treasury refuses it with exit 113 (the fee-change window), and the order has to be signed
again. Keep its last signature away from that window.

### After it lands

1. The code hash matches, and the source is verified (`npm run verify`).
2. `get_treasury_state` returns 39 values: the minimum loan 680,000 at index 29 (700,000 after the second order), 2,500,000 at index 30
   (the retired slot, until the second order), the two rates, 1311 and 4,294,967,295 at indices 35 to 38.
3. **The second order:** `set_auction_floors_v2(585938, 700000, 0)` with `scripts/setAuctionFloors.ts`,
   sent while bids are open (a raise is refused with 113 in the fee-change window). Index 29 then reads
   700,000, the stake ceiling 3,150,000, and index 30 reads 0.
4. **Once the upgrade round has left `distributing`** (not mid-chain), the governor resets the assumed fine
   to 0 with `scripts/setAssumedFine.ts`.
5. A bid below the minimum loan or above the stake ceiling is refused (exit 102, 109). A deposit succeeds, and
   `get_pending_take` reads the new take.
6. Set `migratorName` in `scripts/upgradeCode.ts` back to `null`, so the next upgrade does not carry the
   migrator again.

### Operating rule from this release (until the recovery release)

**Never set the pool floor rate near 0.** It is what bounds manipulation of the deposit price: a gift to an
unelected loan's contract can make it a measured loan, but only for about the loan's floor take, and the
pricing rate never falls below the grossed floor. At a floor near 0 the same trick costs a few GRAM and can
halve the deposit price for two or three rounds. See the deposit pricing spec, *Operating rule*.

### Rollback to `7cc86109…`

**The strip migrator `upgrade-code-test/StripBundle202612` is mandatory.** The live code ends
`unpack_loan_config` and `unpack_participation` with `end_parse`, so it cannot read the blocks and the
tails the new code appends. Without the migrator the upgrade lands anyway (its own check reads only the
root), but the live code then cannot parse `loan_config` or the participations, `get_treasury_state`
fails with exit 9, and so would every operation that reads them. The dry run in `scripts/upgradeCode.ts`
reports not ok in that case: **never sign a rollback whose dry run is not ok.**

**Build it from the old source.** `scripts/upgradeCode.ts` compiles the `contracts/` that are checked out,
so a run from `main` would send the bundle's code again. Put the `contracts/` of commit `c127fbd` (it builds
`7cc86109…`) in the tree, keep `wrappers/upgrade-code-test/` from `main` for the migrator, and set
`migratorName` to `upgrade-code-test/StripBundle202612`. Check that the script prints the new code hash
`7cc8610979975320…` before anyone signs.

- The strip migrator removes the optional blocks of `loan_config` and the tail of every participation. It
  throws `0xa101` while a participation is `distributing`, like the guard.
- The measured rates and the assumed fine are lost, and the governor sets them again after a later
  upgrade.
- It leaves each owing round's `pending_take` as stored (the sum of `k`, not of the pool floors), so
  deposits are priced slightly high, in stakers' favour, until those rounds settle.
- The live code refuses `set_min_loan` (exit 107), takes shrinks after the close again, and reads a stored
  700,000 as the old least loan plus collateral.
- **After the rollback**, the governor sets `stake_cap_floor` back to 2,500,000 with the old setter: send
  `set_auction_floors_v2` with the pool floor rate unchanged, the minimum you want (700,000 or back to
  680,000), and 2,500,000
  (`sendSetAuctionFloorsV2` of `wrappers/Treasury.ts`; `scripts/setAuctionFloors.ts` now always sends 0 for
  that value, so use a one-off call). The live code reads the retired 0 as no cap floor.
- Every getter consumer takes the 35-value tuple again; check each against it, as after the seat fee
  auction's rollback.
- **Restart `fleet-borrower` on both hosts** after the rollback lands: once it has read 39 values it holds every
  round until restarted (sticky limits mode). The public borrower's announcement of the rollback says the same.

## The Seat Fee Auction

> **Already performed on mainnet, 2026-12-11 19:38:10 UTC** (code hash `7cc86109…`). Spec
> `docs/specs/2026-12-09-seat-fee-auction.md`. The migrator `seat_auction` and the rollback
> `strip_seat_auction` were deleted from the repo after the upgrade landed (no migrator is carried
> now; the next release's is *The December 2026 bundle* above). Kept as the record of what was run.

The loan auction ranks bids by seat fee per GRAM lent (`request_loan_v2`). The pool gets a governor-set
floor rate, and the minimum seat rate replaces the flat fee. The storage layout does not change, but three
slots change meaning, so the upgrade needs a migrator.

### The migrator `seat_auction`

`wrappers/upgrade-code-test/seat_auction.fc` (`SeatAuction`, deleted after the upgrade landed).

- **It refunds every standing bid.** Each request in each open participation gets its collateral back in a
  `request_rejected`, the request fee is not refunded, `total_borrowers_stake` and `total_request_fees`
  are lowered as the max_validators eviction lowers them, and the participations are removed. Borrowers
  bid again with `request_loan_v2`, which creates the participation anew. Loans already staked,
  validating, held or recovering are copied untouched and settle under the unchanged settlement code.
- **It writes two values.** The pool floor rate becomes 585,938 nanoGRAM per GRAM lent (586 GRAM per
  million, the old `min_efficiency` 600 converted) and the minimum seat rate 50,000 (50 GRAM per million).
  The governor can change either in a fee-change window.
- **It has three guards, and the upgrade reverts whole on any of them.**
  - `0xa101`: a participation is `distributing`, so the upgrade cannot land inside a decide chain.
  - `0xa102`: `now ≥ participate_since − 4 h − 1 h`, for the round `get_times` names as next. Later than
    that, an upgrade signed late could land after `participate_since` and refund the open round with
    nobody left to bid, or after the base close, where the first new bid opens a 15-minute window that
    locks out slower borrowers. The multisig runs whenever its last signer signs, so the guard is in the
    migrator and not only in the script. `scripts/upgradeCode.ts` prints the deadline and whether it is
    still open.
  - `0xa103`: the refunds would exceed 250 messages. The action list holds 255.
- **Refunds are sent without `ignore_errors`**, so a refund that cannot be sent reverts the whole upgrade.
- Gas grows with the open requests. The test measures 50 requests in each of two open participations,
  100 refunds in all: 309,370 gas.

### Rollback `strip_seat_auction`

`wrappers/upgrade-code-test/strip_seat_auction.fc` (deleted with it), back to `b8a49e87…`. It has the same three guards,
refunds the open requests (their keys and meanings differ between the two codes), and writes
`min_efficiency` 600 and the flat fee of 50 GRAM back. Staked loans settle under either code.

The rollback can't land while a participation is `distributing`, and its time guard keeps it out for
about 7.5 hours of every round. If a fault in the new code leaves a round stuck in `distributing`,
the rollback can never run: fix forward instead, with new code that fixes the fault, sent without
this migrator. This limit was accepted on 2026-12-09.

After the rollback lands, restart every borrower that runs the seat auction code (`fleet-borrower` and the
public `borrower` v3). Once a borrower has seen the 35-value getter it stays in seat mode and reads a
shorter tuple as a lagging liteserver, so it bids nothing until restarted. Its `getter-length` alert says
so. This was accepted on 2026-12-10.

### Before sending

1. **Borrowers first.** Every borrower must send `request_loan_v2`. `fleet-borrower` sizes collateral with
   the pool floor and the seat fee plus headroom for the top-up it wants, reads indices 33 and 34, and
   sends bounceable. The public `borrower` and the `docs/integration.md` update go out the same day.
   Outside borrowers miss rounds until they update.
2. **Positional readers of `get_treasury_state`** (the full list is in *Changing the shape of a getter*).
   The tuple grows from 33 to 35 values, and indices 28 and 31 now read 0.
   - `gauge` checks the field count and moves to 35.
   - `poker` guards `len < 26`, so the append is safe, and its alerts that read the old floor need a look.
   - `club-server` reads a longer tuple with its newest layout.
   - `sdk`, `mcp`, `website`, `jackpot`, the DefiLlama adapters, the explorer actions in `opentonapi` and
     `tongo` (the new op) and the run-book each need the check in that section.
3. **Timing.** Right after a round starts, at the start of a bidding window and outside any decide chain.
   Check the migrator time guard that `scripts/upgradeCode.ts` prints before the first signature, and
   have every signer ready, since the guard closes an hour before the base close.
4. **Dry run.** `scripts/upgradeCode.ts` replays the upgrade against live state, with the live config,
   clock and balance. Check that the data diff shows only the two rewritten rates and the refunded
   requests, and that the refund count matches the standing bids. The dry run matches each non-bounceable
   refund to a standing bid's collateral, and it fails when a refunded borrower still has an open request,
   when `total_borrowers_stake` does not fall by exactly the refunds, when the upgrade (either way) leaves
   any standing bid unrefunded, or when the rates are not the migrator's 50,000 and 585,938 (the
   rollback's 600 and 50 GRAM), as an upgrade sent without the migrator would leave them.
5. **Publish the migrator hash** with the code hash, as for every migrator.

### After it lands

1. The code hash matches, and the source is verified (`npm run verify`).
2. `get_treasury_state` returns 35 values: 0 at 28 and 31, 50,000 at 33, 585,938 at 34.
3. No open participation remains and every refunded borrower got its collateral back.
4. A bid with `request_loan_v2` lands, and an old `request_loan` bounces with exit 107.
5. A deposit after it succeeded. `poker`, `gauge` and `fleet-borrower` read the new state without errors.
6. The first settled round under the new code pays the seat fee `F′` to the recipient.
7. Set `migratorName` in `scripts/upgradeCode.ts` back to `null`, so the next upgrade does not carry the
   migrator again (done: commits `ae3e541` and `fb8dda2`).

## Changing the shape of a getter

`get_treasury_state` returns a flat tuple that every consumer reads **positionally**. A field inserted
into the middle of it breaks nothing on chain and every off-chain reader — so **append**. Storage is a
separate question with a separate answer: nothing off chain parses the extension cell, so a new field
goes wherever it belongs there, and only the tuple has to stay append-only. The round-duration release
tied the two together and paid for it; the census below is what that cost.

Insert only when there is a reason that survives contact with this section, and then treat the list
below as the rollout checklist — for that tuple, or for `get_times`, `get_participation`,
`get_loan_request` or `get_treasury_fees` — and grep `~/code/HipoFinance/` for the method name before
sending, because the list is a floor. Where a field lands matters even then: an insert after
`last_settled_round` spares `yield-server`, and one after `current_rate` does not.

**In this repo**, updated in the same commit as the contract: `wrappers/Treasury.ts`
(`getTreasuryState`, `TreasuryConfig`), `wrappers/migrationDryRun.ts`, `scripts/showState.ts`.

**Ours, deployed alongside the upgrade:**

| repo                 | reads                                                                               | notes                                                    |
| -------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `borrower`           | `process.go`, tonutils-go, indices for `participations`, `stopped?`, `borrower_fee` | **roll this one with the treasury** — see below           |
| `poker`              | `poke/state.go`, indices for `participations` and `stopped?`                        | guards `len < 26`, the right way round, so an append is safe |
| `club-server`        | `game/tonclient/hipo.go`, layout per known length, newest layout for longer tuples   | since the 2026-09 fix a longer tuple reads with the newest layout, so an append is safe; a SHORTER unknown length is still refused |
| `sealed-borrower`    | `borrower/process.go`, same indices as `borrower`                                   | private; safe on appends, but sends `request_loan` and must roll with the treasury |
| `jackpot`            | `scripts/lib/common.ts` `readTreasuryRoles`, skips 16 fields for `halter` and `governor`; the contract uses `provide_current_quote`, `transfer_notification`, Hipo's wallet address derivation, `unstake_tokens`, `withdrawal_notification` and the rollback path | deploy script only for the tuple, so an append is safe; check the contract on every treasury, parent or wallet release. The Jackpot sends back any NFT whose `ownership_assigned` names a real `prev_owner`: a bill or collection release that makes bills transferable or makes them send that notice would let the Jackpot give away an unstake bill |
| `website`            | through the sdk wrapper                                                             |                                                          |
| `mcp`                | through the sdk wrapper                                                             |                                                          |
| `sdk`, `sdk-example` | `Treasury.ts`, sequential `stack.read*`                                             | the wrapper everything else inherits                     |
| `gauge`              | `actor/treasury.go`, checks the field count                                         | the check was an equality; **broke on an append** — see below |
| `vesting`            | `index.html`, `HIPO_JETTON_MINTER_ADDRESS_INDEX`, then `.loadAddress()`             | live at `vesting.hipo.finance`; **still broken on index 5** — see below |
| `club-web`           | built bundle in `HipoFinance/club-web-build`; source is `HipoFinance/club-web`, via the `sdk` | live at `club.hipo.finance`; fixed 2026-09-07 by an SDK bump |
| `dune`               | `exporter/export-rates.mjs`, indexed with a comment naming each position             | its cron failed silently for a day; fixed 2026-09-07      |
| `burner`             | `scripts/deployBurner.ts`; `imports/constants.fc` cites an index in a comment        | deploy-time only; was broken, fixed 2026-09-07           |

`vesting` was recorded here as "fixed 2026-09-07" until 2026-09-21, when re-running this census
found the live page still serving `HIPO_JETTON_MINTER_ADDRESS_INDEX = 5` — `deficit` since the
deficit release, where the code expects `parent`. So a vesting holder cannot resolve their hGRAM
wallet address today. The fix exists only on the unmerged branch `upstream-hipo-parent-index`;
`origin/main`, which carries the CNAME, still has index 5. Unrelated to this release, and a reminder
that a census line saying "fixed" is a claim to re-verify rather than to trust.

`club-server` was missing from this table entirely until the same census. It is the sharpest case of
the `gauge` lesson: its layout map is keyed on the exact tuple length, so **every** append takes it
off the air, and its recovery has a deadline — settling rounds park as unreadable and
`replay-rewards` must run one round per cycle, oldest first, on the old build, before the block
state is pruned. Adding the new length is safe to deploy before the upgrade, because the old length
keeps working.

`club-web` deserves its own line in a rollout, because fixing it is not a code edit. The source is
`HipoFinance/club-web` (private; `HipoFinance/club` until 2026-09-10, and `HipoGang/webapp` until
2026-09-08), which reads the treasury only through `@hipo-finance/sdk`, so it is fixed by bumping
that dependency. The build output lives in a second, **public** repo, `HipoFinance/club-web-build`
— that split is not tidiness, it is what lets a private source serve a public Pages site without a
paid plan, so do not try to collapse it.

Deploying it is **automatic** since 2026-09-08: a push to `club-web`'s `main` builds the site and
publishes `dist/` into `club-web-build`, and the workflow then reloads the live page until it
reports the commit it just built. So the rollout step here is an SDK bump and a commit, not a
manual build. Do not commit to `club-web-build` by hand — the next push to the source silently
discards it.

Readers that take only `total_coins` and `total_tokens` survive any insert after index 2 and are
listed so the next census does not have to rediscover them: `hpo-trader/trader/tonclient/hipo.go`
(and its comment is right — never read the rate pair as an exchange rate) and
`website/scripts/hipo-fund-snapshot.mjs`.

`driver` and `hipostat` read the tuple too, both from a shape several releases stale. Both were
archived on 2026-09-07 and are no longer part of any rollout.

**Upstream, needing merged PRs:** `dimension-adapters/fees/hipo` reads `stack[1]`, `[12]`, `[13]`,
`[14]` and `[19]`; `yield-server/src/adaptors/hipo` reads `stack[12]`, `[13]` and `[14]` and stops.
`DefiLlama-Adapters/projects/hipo` reads `result[0]` and `result[2]`, so it survives any insert
after index 2. Open these once the new shape is live on chain, since the adapters have to read the
tuple as it actually is. Note how much the exact insert point matters: an insert after
`last_settled_round` spares `yield-server` and an insert after `current_rate` does not.

### The census of 2026-09-07, and why this list is still only a floor

The `borrower` failure below was not the only one. A grep of `~/code/HipoFinance/` on 2026-09-07 —
the one this section already tells you to run — found that the round-duration release broke three
more readers that were on nobody's list, because `deficit` took index 5, the slot `parent` had
occupied. `vesting` and `club` are both live user-facing sites and both call an address reader on
what is now an integer, so they throw; on `vesting` that is the call that resolves a holder's hGRAM
wallet address. `dune`'s exporter is a scheduled job, so it failed where nobody was looking: last
success 2026-09-06 11:04 UTC, then four straight failures before anyone noticed. All three were
fixed on 2026-09-07, along with `burner`, which the table had listed as unverified and which turned
out to be broken the same way.

A note on how that last fact was nearly missed. The first pass through `dune` read a **stale local
clone** and concluded the exporter had been dormant since 2026-08-20 — off by two weeks, and it
would have made the outage look like an old, low-stakes one instead of same-day fallout from this
release. `git fetch` before judging a sibling repo's state, and prefer `gh run list` over the commit
log for anything driven by a cron.

Two lessons, in order of importance. First, **run the grep, and grep the deployed artifacts too** —
`club` was only found because the search covered a built `assets/index-*.js` bundle with no local
source. Second, this is the argument that reversed the insert-don't-append decision in
`docs/specs/2026-09-07-two-round-rate-window.md`: a list that has twice failed to be the population
is not a list worth re-running for the sake of field adjacency. **Prefer appending unless there is a
reason that survives contact with this section.**

### Appending is not free either: `gauge`

The two-round-window release appended, moved no existing index, needed no upstream PR — and still
took `gauge` off the air. Its reader guarded itself with `fields != 24`, so a tuple that grew to 26
failed the check and `getTreasuryState` returned an error before reading anything. The whole treasury
series stopped, on an upgrade that could not have touched a single field it reads.

The guard was right to exist and wrong in its comparison: **too few is fatal, too many is not.** A
short tuple means an older treasury whose indices are shifted, and the accessors panic on the type
they did not expect. A long one means the treasury grew, and it only grows by appending. Fixed in
`gauge` to `fields < 24`, with the rule split into a testable function.

So when checking readers before a release, do not stop at "does this index still mean what it says".
Also ask **whether anything asserts the tuple's length**, in a wrapper, a schema, or a test. That is
a different failure and appending does not spare you from it.

### Why `borrower` is not just one more reader

It is the only off-chain sender of `finish_participation` (`op::finish_participation`, `0x23274435`)
— nothing else in the fleet sends it, and the contract has no timer of its own. `loadTreasuryState`
runs at the top of its `Process` loop, so a shifted index takes out the `request_loan` loop and the
recovery poke in the same panic, for every operator running it, not just ours. The failure leaves no
trace on chain to search for: the request never gets built, so there is no bounced message, only
wallets that stop sending.

The consequence is that stakes stay in the elector past `stake_held_until` until somebody pokes the
treasury by hand (`scripts/finishParticipation.ts`) or a borrower on a working build comes along.
That is what happened on 2026-09-06: this release went out without `borrower` on the list, two nodes
missed round `1788759816` entirely, and round `1788628744`'s stakes came back about six hours late,
after a `stake_not_returned` alert. Fixed in `borrower@37f2e4e`.

## Add Deficit Field

> **Already performed on mainnet, 2026-08-25 08:37:57 UTC. Kept as the record of what was run.**
> The upgrade carried code hash `SNR/og76GL2ZxdSSKNEy4HAjs0W4xWpXRvEG5abK3+A=` — the plain
> `Treasury` build, no leftovers — and migrator `f7ce19beb5d30494…`, which is
> `upgrade-code-test/AddDeficit`. `get_deficit()` on the treasury returns 0 and every other field
> is unchanged. `migratorName` is back to `null`. Do not re-run it: the migrator ends its parse
> with `end_parse()`, so a second run throws and reverts the whole upgrade.

One-off migration for the deficit counter, inserting a `deficit` field into root storage between
`total_borrowers_stake` and `parent`, starting at zero. Ship it in the same `upgrade_code` that
deploys the treasury carrying the deficit counter and the borrower refund fix.

The migrator is `wrappers/upgrade-code-test/add_deficit.fc`. It is exercised against a snapshot of
the live mainnet account — real deployed code, real storage cell — in
`tests/TreasuryMigration.spec.ts`.

1. In `scripts/upgradeCode.ts`, set:

    ```ts
    const migratorName: string | null = 'upgrade-code-test/AddDeficit'
    ```

2. Run the script. It prints the migrator hash and its full source, and requires the hash typed
   back before sending. Read the source at that prompt; it is the last point before signing.

3. Set `migratorName` back to `null` once the migration has landed, so the next upgrade does not
   carry it.

4. Verify with `showState.ts`: `get_deficit()` returns 0, and `total_coins`, `total_tokens`,
   `parent`, `governor`, `halter` and the exchange rate are all unchanged. The code hash should
   equal the plain `Treasury` build.

## Mint Dead Shares

> **Superseded procedure, kept as the record of what was actually run.** This migration was
> performed with the old two-deploy method: paste into `upgrade_data`, deploy, reset, deploy
> again. New migrations use `migrate_code` instead — see _How migrations work_ above.

One-off migration for the dead-shares upgrade (see
`docs/specs/2026-07-18-mint-dead-shares.md`). It mints unowned shares backed by the
already-present 10 GRAM storage buffer, **at the current exchange rate**, so existing
holders are not diluted and the treasury balance does not change. Run it in the same
`upgrade_code` that ships the code removing the zero-guards.

1. Use this migrate code in `treasury.fc`:

    ```func
    () upgrade_data(slice src, int query_id, cell new_data, slice return_excess) impure method_id {
        ;; Add code for upgrading data here.

        ;; This is just a template, and will only run after upgrade_code.
        ;; If data is upgraded, remember to reset this code,
        ;; so that the next upgrade won't change data by mistake.
        int dead_tokens = muldiv(fee::treasury_storage, total_tokens, total_coins);
        total_coins += fee::treasury_storage;
        total_tokens += dead_tokens;
        save_data();

        ;; Do not change the following code.
        governor = null();
        load_data();
        unpack_extension();

        throw_unless(err::access_denied, equal_slice_bits(src, governor));

        builder excess = begin_cell()
            .store_uint(op::gas_excess, 32)
            .store_uint(query_id, 64);
        send_msg(false, return_excess.to_builder(), null(), excess, 0, send::remaining_value + send::ignore_errors);

        throw(0);
    }
    ```

2. Run the `upgradeCode.ts` script.

3. Reset the `upgrade_data` function and `upgradeCode.ts` script and deploy again to bring
   treasury back to the released code hash.

4. Verify with `showState.ts`: the exchange rate is unchanged, `total_coins` grew by
   exactly 10 GRAM, and `total_tokens` grew by `muldiv(10 GRAM, total_tokens, total_coins)`
   (computed on the pre-migration values).

## Add a New Bill Code

> **This procedure no longer works as written and must be redesigned before its next use.** It
> passes the bill code through `new_data` as _data_, and that field is now `migrate_code`, which
> the treasury executes. Passing a plain data cell there fails the upgrade — safely, but it fails.
>
> Rewriting it as a migrator runs into one open problem: FunC has no cell-literal syntax, so a
> migrator cannot embed an already-compiled cell such as `Bill` in its source. Solving that needs
> either a payload channel alongside the migrator, or a migrator that reads a ref attached to its
> own cell. Neither is built. Steps below are kept for the sequencing, which is still correct.

1. Add the new code as a library using `addLibrary.ts` script:

    ```ts
    const code = await compile('Bill')
    ```

2. Add the new code as new data for the migrate process in `upgradeCode.ts`:

    ```ts
    const mainBillCode = await compile('Bill')
    const billCode = exportLibCode(mainBillCode)
    const newData = beginCell().storeRef(billCode).endCell()
    ```

3. Find the last `round_since` in a state after `open` using the `showState.ts` script. Add 1 to that value and use it in the next step instead of `X`.

4. Use a migrate code in `treasury.fc` like this:

    ```func
    () upgrade_data(slice src, int query_id, cell new_data, slice return_excess) impure method_id {
        ;; Add code for upgrading data here.

        ;; This is just a template, and will only run after upgrade_code.
        ;; If data is upgraded, remember to reset this code,
        ;; so that the next upgrade won't change data by mistake.
        slice s = new_data.begin_parse();
        cell bill_code = s~load_ref();
        s.end_parse();
        bill_codes~udict_set_ref(32, X, bill_code);
        pack_extension();
        save_data();

        ;; Do not change the following code.
        governor = null();
        load_data();
        unpack_extension();

        throw_unless(err::access_denied, equal_slice_bits(src, governor));

        builder excess = begin_cell()
            .store_uint(op::gas_excess, 32)
            .store_uint(query_id, 64);
        send_msg(false, return_excess.to_builder(), null(), excess, 0, send::remaining_value + send::ignore_errors);

        throw(0);
    }
    ```

5. Run the `upgradeCode.ts` script.

6. Reset the `upgrade_data` function and `upgradeCode.ts` script and deploy again to bring treasury back to previous code hash.

7. Log code hash for Bill.

8. Wait for last round used in finding `round_since` to finish.

9. Remove all old bill codes from `bill_codes` by upgrading treasury with this `upgrade_data` function:

    ```func
    () upgrade_data(slice src, int query_id, cell new_data, slice return_excess) impure method_id {
        ;; Add code for upgrading data here.

        ;; This is just a template, and will only run after upgrade_code.
        ;; If data is upgraded, remember to reset this code,
        ;; so that the next upgrade won't change data by mistake.
        ( _, cell bill_code, int f? ) = bill_codes.udict_get_max_ref?(32);
        throw_unless(err::invalid_parameters, f?);
        bill_codes = new_dict().udict_set_ref(32, 0, bill_code);
        pack_extension();
        save_data();

        ;; Do not change the following code.
        governor = null();
        load_data();
        unpack_extension();

        throw_unless(err::access_denied, equal_slice_bits(src, governor));

        builder excess = begin_cell()
            .store_uint(op::gas_excess, 32)
            .store_uint(query_id, 64);
        send_msg(false, return_excess.to_builder(), null(), excess, 0, send::remaining_value + send::ignore_errors);

        throw(0);
    }
    ```

10. Run steps 5 to upgrade treasury.

11. Run step 6 to reset treasury code hash.

12. Remove old library from librarian by executing `removeLibrary.ts` script.

## Borrower Fee

> **Already performed on mainnet.** Spec: `docs/specs/2026-08-31-borrower-fee-hpo-burn.md`. Kept as
> the record of what was run. The treasury now carries the borrower-fee layout, and the fee itself
> has been set by governance rather than being left at the zero the migrator seeds. Do not re-run
> it: the migrator ends its parses with `end_parse()`, so a second run throws and reverts the whole
> upgrade.
>
> The code this released has hash `200e562398228a563957dbac54f6c8fc869b5b93f247d4f6e5b32059b4bd626e`.
> Its fixture was deleted with the migrator, once later releases landed.

Adds the borrower fee, widens `borrower_reward_share` to 16 bits, and snapshots the fee rate into
each loan request. Three stored layouts change together and the migrator converts all three in one
transaction:

1. the extension gains `borrower_fee` (`uint16`) after `governance_fee`, at zero
2. every request gains a 16-bit `borrower_reward_share` (from `share8 * 257`, exact) and a 16-bit
   `request_fee` (zero — those loans were committed before the fee existed and recover untaxed)
3. every participation's `sorted` dict is rekeyed from 112 to 120 bits

The migrator is `wrappers/upgrade-code-test/add_borrower_fee.fc`, exercised in
`tests/BorrowerFeeMigration.spec.ts` against storage built in the deployed shape and upgraded from
the deployed code, which the test compiles out of git rather than the working tree.

### Before sending

1. **Confirm the burner.** `burner::addr` is
   `EQAGPJMxJ73OLpHUgQhI5YeQe2ZuAuUQ-4f_zfN4rV2Fl6Jp`, the deployed burner from the sibling `burner`
   repository. It treats `op::take_borrower_fee` as a payment rather than a known op, so nothing on
   its side has to change; check that it is still active and still that code before enabling the fee.
2. **Send while `total_borrowers_stake` is zero.** Read it with `showState.ts`. Zero means no
   pending requests, so `requests` and `sorted` are empty on every participation and step 3 above is
   a no-op — only the records in `staked` and `recovering` need converting, which is about four.
   The migrator's cost scales with the number of stored requests, so check the count rather than
   assuming it.
3. **Upgrade the treasury BEFORE the borrowers, not after.** This is a breaking change to
   `op::request_loan`: `borrower_reward_share` is now a `uint16` out of 65535. Both orderings have a
   window in which requests bounce, so the question is which window you control.

   - Borrowers first: they send 16 bits to a treasury that reads 8, leaving 8 bits over at
     `end_parse()`. It throws. Every request bounces from the moment they are upgraded until the
     treasury is, and that gap is bounded only by how long you wait for
     `total_borrowers_stake == 0`.
   - Treasury first: old borrowers send 8 bits where 16 are read, which underflows and throws. They
     bounce only until you roll the binaries — and the deploy condition itself
     (`total_borrowers_stake == 0`) already puts you between request windows, so the gap is a window
     you chose rather than one you are waiting out.

   Nothing is lost either way. `request_loan` is bounceable, so the collateral returns; the cost is a
   missed round. Port an existing bid by multiplying by 257 — a share of 8 becomes 2056, identical
   economics.

### How long the window is

`total_borrowers_stake` drops to zero when a round's requests are consumed by
`participate_in_election`, and stays there until the validator set rotates and borrowers begin
requesting for the round after. That is the whole gap, and it recurs every round period — 65536 s,
about 18 h 12 m.

The borrower's request loop has a one-minute floor, so it fires within about a minute of a round
opening. Do not plan on borrowing time from the far end of the window.

Read the exact edge before starting: `showState.ts` gives `total_borrowers_stake` and the
participation states, and the round the treasury is about to rotate into is the largest `round_since`
in `participations`. On 2026-09-05 the gap ran until 17:19:04 UTC, roughly 1 h 50 m from when it was
measured.

### Running it

1. In `scripts/upgradeCode.ts`, set:

    ```ts
    const migratorName: string | null = 'upgrade-code-test/AddBorrowerFee'
    ```

2. Run the script. It prints the migrator hash and its full source and requires the hash typed back.

   **The dry run will not show a field diff for this upgrade.** `dryRunUpgrade` reads state through
   `get_treasury_state`, and this upgrade adds a field to it, so neither side can be itemised by a
   single wrapper. It reports `STATE DIFF: not readable across this upgrade`, and the code hash, data
   hash and cell size still hold. Read the migrator, not the diff.

3. Set `migratorName` back to `null` once it has landed.

4. Verify with `showState.ts`: `borrower_fee` reads `0 (0.00% of borrower reward) disabled`, and
   `total_coins`, `total_tokens`, `parent`, `governor`, `halter` and the exchange rate are unchanged.
   The code hash should equal the plain `Treasury` build.

5. Enable the fee as a **separate** governance action once the upgrade is confirmed healthy:

    ```
    npx blueprint run setBorrowerFee
    ```

   `32767` is half of each borrower's contractual share of a round's reward. The script prints the
   current rate, the share every borrower currently in the book bid, and what the new rate would take
   from each — the same rate is a different deal for each of them, which the number alone hides — and
   then asks for the value to be typed a second time.

   `0` remains the kill switch, and it disables the `fee::min_burn` floor along with the rate. The
   rate is snapshotted into each request, so setting it never reprices a loan already requested; it
   applies from the next request onwards.

## Round Duration

> **Already performed on mainnet, 2026-09-06.** Spec: `docs/specs/2026-09-06-round-duration.md`.
> Kept as the record of what was run. `get_treasury_state` returns 24 fields on chain and
> `get_deficit` answers with exit code 11. Do not re-run it: the migrator ends its parses with
> `end_parse()`, so a second run throws and reverts the whole upgrade.

Adds `round_duration` and `last_settled_round` (`uint32` each) to the extension, immediately after
`current_rate`. They record the interval the rate pair grew over, so an APY can be computed from a
single `get_treasury_state` call and stays correct when the protocol skips rounds. No other layout
changes, and `participations` is moved as an opaque dict.

**This release also changes the shape of `get_treasury_state`,** which is a separate matter from the
storage migration and does not involve the migrator at all. `deficit`, `round_duration` and
`last_settled_round` are returned in their storage positions rather than appended, so the tuple goes
from 21 values to 24 and every reader that indexes it by position must be updated. Plan that as part
of the rollout, not after it:

The release also **removes the `get_deficit` method**, for the same reason: the tuple now covers
everything stored, so the standalone getter had nothing left to add. Anything calling it gets a
failed get method rather than a wrong answer.

- **Ours, to deploy alongside** and **upstream, needing merged PRs:** see
  _Changing the shape of a getter_ above. The gauge additionally calls `get_deficit`, so it needs
  the getter removal as well as the reordering.
- Old readers fail loudly rather than quietly: the first inserted field arrives where an address is
  expected, so they throw instead of reporting wrong numbers.
- **`borrower` was left off this list when the release went out, and that is what the checklist
  above exists to prevent.** It reads `participations` at what is now `parent`, so it panicked on
  every cycle: two validators missed round `1788759816` and a stake sat in the elector about six
  hours past `stake_held_until`, because nothing else sends `finish_participation`. `hipostat` and `driver`
  were found stale in the same sweep, and both have since been retired. Naming the readers the requester
  happens to remember is not the same as enumerating them.

The migrator is `wrappers/upgrade-code-test/add_round_duration.fc`, exercised in
`tests/TreasuryMigration.spec.ts` against the captured mainnet account, chained through the deficit
and borrower-fee migrations so each migrator is tested against the layout it was written for.

Unlike the borrower-fee migration, this one's cost does not scale with anything stored, so it does
**not** need a window with `total_borrowers_stake` at zero.

### Before sending

1. **Confirm the starting layout.** This migrator reads the borrower-fee layout, which is what is on
   chain: the borrower-fee migration above has already run. So this upgrade goes out on its own, with
   nothing to chain ahead of it. Confirm before sending anyway, since it is one command —
   `showCodeHashes.ts` should report
   `200e562398228a563957dbac54f6c8fc869b5b93f247d4f6e5b32059b4bd626e` for the treasury. Against a
   pre-borrower-fee treasury this migrator reverts, which is the safe failure but a wasted
   transaction.
2. **Check the seeds.** The migrator reads config params 15 and 34 and seeds `round_duration` with
   `validators_elected_for` and `last_settled_round` with the current round's start. The dry run
   prints both: `round_duration` should be the network's round length in seconds (~65536) and
   `last_settled_round` a plausible recent timestamp. `0 -> 0` on either means the migrator did not
   run.

### Sending

1. In `scripts/upgradeCode.ts`, set:

    ```ts
    const migratorName: string | null = 'upgrade-code-test/AddRoundDuration'
    ```

2. Run the script. It prints the migrator hash and its full source, and requires the hash typed back
   before sending. Read the source at that prompt; it is the last point before signing.

3. Set `migratorName` back to `null` once the migration has landed.

4. Verify with `showState.ts`: `round_duration` and `last settled` are populated, the `deficit` line
   still reads (it comes from the state tuple now, not from `get_deficit`), the APY line still reads
   sensibly, and `total_coins`, `total_tokens`, `parent`, `governor`, `halter`, the exchange rate and
   `borrower_fee` are all unchanged. `borrower_fee` is the one to read closely — it is live,
   so it carries a real rate rather than zero, and the migrator rewriting the extension around it is
   the only thing standing between that rate and a silent reset. The dry run prints it before and
   after. The code hash should equal the plain `Treasury` build.

### After it lands

`round_duration` is nominal until the first round settles under the new code, at which point it
becomes a real measurement. Consumers can move to it immediately — the seed is the right answer for
a protocol that is validating every round — but the value is only load-bearing after that first
settlement.

Both temporary cross-version reads are gone, removed after the upgrade landed and the chain was
checked rather than assumed: `get_treasury_state` returns 24 fields on mainnet, `get_deficit` answers
with exit code 11, and `round_duration` and `last_settled_round` came back seeded at 65536 and the
current round. What went with them: the 21-value branch in `getTreasuryState` and its `getDeficit`
fallback, the `getDeficit` wrapper method itself, `showState`'s `duration === 0` fallback to
`getTimes`, and the test that read a pre-upgrade treasury through the released wrapper.

The migration specs still assert on pre-upgrade state, and they read it off the storage cell now --
`parseBorrowerFeeEraState` in `BorrowerFeeMigration.spec.ts` and `readEraExtension` in
`TreasuryMigration.spec.ts` -- which is what the fixture-reading helpers in those files already did.
A migration spec whose subject is an older layout cannot go through a wrapper that tracks the
current one, and pretending otherwise is what the tolerance was papering over.

The downstream updates are the other half of this rollout. Ours go out with the upgrade; the two
DefiLlama PRs are opened once the new shape is live on chain, since the adapters have to read the
tuple as it actually is.

## Two-Round Rate Window

> **Already performed on mainnet, 2026-09-07.** Spec: `docs/specs/2026-09-07-two-round-rate-window.md`.
> Kept as the record of what was run. Verified on chain rather than assumed: `get_treasury_state`
> returns **26** values, the deployed code hash is
> `430d16608514e5b924e6abc8621820dc4b5328baab456a71fc114e2e6d978dd6` (the plain `Treasury` build),
> `mid_rate` came back at `1163839627` equal to `previous_rate`, `mid_round` at `1788628744` equal to
> `last_settled_round - window_duration`, and `borrower_fee` survived the extension rewrite at `32767`.
> Do not re-run it: the migrator ends its parses with `end_parse()`, so a second run throws and reverts
> the whole upgrade.

Two changes to what the treasury publishes about its own growth, and one layout change to carry them.

- The rate window is measured in `burn_ready_participations`, once per barrier release, instead of in
  `recover_stake_result` at settlement. Settlement is not ordered, so the old placement paired a delta
  from one event with an interval from another; at the barrier the pairing is exact by construction.
- The window spans **two** releases instead of one, which cancels the round-to-round oscillation
  `rounds_imbalance` produces. `round_duration` is renamed `window_duration` — same position, same
  width, and about twice the value.
- `mid_rate` (`store_coins`) and `mid_round` (`uint32`) are stored after `last_settled_round`, with
  the pair they describe, and **appended** to the getter tuple, which goes from 24 values to 26.

### This one does not break any reader

Deliberately, and it is the point of the design. Positions 0–23 are untouched and the three window
fields keep their meaning — start rate, end rate, span — so anything that annualises by dividing by
the span keeps working with no change and simply stops seeing a sawtooth. Verified against the code,
not assumed: `dimension-adapters` (`stack[1]`, `[12]`, `[13]`, `[14]`, `[19]`), `yield-server`
(`stack[12]`, `[13]`, `[14]`), `DefiLlama-Adapters` (`result[0]`, `[2]`), `hpo-trader` and
`website/scripts/hipo-fund-snapshot.mjs` (both `0`, `1`) all keep working untouched. **No upstream PR
is needed.**

What does need updating is ours, and only for the rename, which is a compile error rather than a
silent break: `wrappers/Treasury.ts`, `wrappers/migrationDryRun.ts`, `scripts/showState.ts` in this
repo, then `sdk` and everything downstream of it. Announce the widened window in the release notes so
nobody reads a doubled `window_duration` as a bug.

**Done 2026-09-08**: `sdk@6.0.0`, then `website`, `mcp`, `sdk-example` and the club app (rebuilt into
its Pages repo). One trap surfaced there and it is the reason to read a rename rather than
apply it: the website's `roundsPerYear` counts HPO reward payouts and needs a **round length**, not
this window. Renaming it mechanically would have said rounds take ~36h and halved every HPO figure on
the page. The treasury no longer publishes a round length at all, so anything that needs one must
take it from `get_times` or a constant — grep for round-length uses separately from APY uses.

`vesting`, `club`, `dune` and `burner` were broken by the *previous* release and were all fixed on
2026-09-07, after this one landed. `gauge` was broken by *this* release, through a field-count
assertion rather than an index — see _Appending is not free either_ above.

### The migrator

`wrappers/upgrade-code-test/add_two_round_window.fc`, exercised in `tests/TreasuryMigration.spec.ts`
against the captured mainnet account, chained through the deficit, borrower-fee and round-duration
migrations so each migrator keeps being tested against the layout it was written for.

Unlike `add_round_duration.fc` it **reads no network config**. The seeds come from state the treasury
already holds — `mid_rate = previous_rate` and `mid_round = last_settled_round - round_duration` —
which reconstructs the observation one release back, because that is exactly what the old pair and its
interval describe. So the published window is unchanged on landing and becomes a genuine two-round
window at the first release after the upgrade, with no warm-up.

It asserts `round_duration > 0` and `last_settled_round > round_duration` before seeding. Both hold on
chain today (65536 and `1788694280`), and a violation would publish a nonsense span with nothing on
chain saying so.

Its cost does not scale with anything stored, so it needs **no** quiet window with
`total_borrowers_stake` at zero.

### Before sending

1. **Confirm the starting layout.** This migrator reads the round-duration layout, which is what is on
   chain. `showCodeHashes.ts` should report the round-duration release's treasury hash, and
   `get_treasury_state` should return 24 values. Against any earlier treasury it reverts, which is the
   safe failure but a wasted transaction.
2. **Check the seeds in the dry run.** `mid_rate` should equal the `previous_rate` printed beside it,
   and `mid_round` should equal `last_settled_round` minus `window_duration`. `0 -> 0` on either means
   the migrator did not run.
3. **Read `window_duration` on the before side.** It is the value the migrator carries through and the
   one `mid_round` is derived from, so a wrong value here propagates.

### Sending

1. In `scripts/upgradeCode.ts`, set:

    ```ts
    const migratorName: string | null = 'upgrade-code-test/AddTwoRoundWindow'
    ```

2. Run the script. It prints the migrator hash and its full source, and requires the hash typed back
   before sending. Read the source at that prompt; it is the last point before signing.

3. Set `migratorName` back to `null` once the migration has landed.

4. Verify with `showState.ts`: `mid_rate` and `mid_round` are populated where they read zero before,
   `window_duration` and `last settled` are unchanged, the APY line reads the same as it did (the
   window has not widened yet — that happens at the first release), and `total_coins`, `total_tokens`,
   `parent`, `governor`, `halter`, the exchange rate, `deficit` and `borrower_fee` are all unchanged.
   The code hash should equal the plain `Treasury` build.

5. **Then remove the cross-version read.** Done, after the chain was checked rather than assumed.
   `getTreasuryState` had branched on a stack length of 24 so it could read a pre-upgrade treasury —
   without it `showState` and the dry run cannot read the chain *before* this upgrade, which is when
   they are needed, and both threw `EOF` until it was added. Gone with it: the branch, the
   `midRate`/`midRound` zero fallbacks, and the cross-version case in `tests/TreasuryMigration.spec.ts`.

   Note for next time: this was **missed in the first release commit** and only surfaced when the
   upgrade script was run. The two releases before it both carried the same branch, so it belongs on
   the checklist rather than in anyone's memory — if a release changes the tuple's length in either
   direction, the wrapper needs to read both sides of it until the chain has caught up.

### After it lands

The first barrier release after the upgrade publishes the first genuine two-round window, at which
point `window_duration` doubles and the APY figure stops alternating. That is expected, not a
regression — watch for it rather than being surprised by it, and check that `last_settled_round`
advances with it.

**The APY itself must not move materially.** `window_duration` doubling is not a halving of the
published rate: `previous_rate` rolls back to the observation two releases ago at the same moment, so
the window covers two rounds of reward over two rounds of time and both halves of the ratio scale
together. A reading that actually halves means the two halves came from different events, which is
the defect this release removed — treat it as a bug and not as the new normal.

For this release the numbers were known in advance, because no release had happened yet when the
upgrade landed. **It fired on 2026-09-08 and every predicted value matched**, which is the proof the
migrator seeded the mid slot correctly and that the roll in `burn_ready_participations` reads each
old value before overwriting it:

| field                | before     | predicted  | observed on chain |
| -------------------- | ---------- | ---------- | ----------------- |
| `window_duration`    | 65536      | 131072     | **131072**        |
| `last_settled_round` | 1788694280 | 1788759816 | 1788759816        |
| `mid_rate`           | 1163839627 | 1164156495 | 1164156495        |
| `mid_round`          | 1788628744 | 1788694280 | 1788694280        |
| `previous_rate`      | 1163839627 | unchanged  | 1163839627        |

`current_rate` came out at `1164402398`, so the published APY is **12.33%** — normal, and not the
~6% a genuine halving would have shown. Worth recording what the *old* code would have published
from the same release: **10.70%**, annualising the newest observation alone. The 1.6-point gap is
exactly the round-to-round noise this release exists to remove, so that spread is the feature
working rather than a discrepancy to chase.

If `window_duration` is ever back at 65536 well after a round's `stake_held_until`, something did
not release.

Watch also for the change this makes to *when* the pair moves: nothing is published while an older
round still owes its reward. In the elector-rejection case that is about a round of silence where
there used to be a spurious 0%. A stale `last_settled_round` with a healthy `participations` list is
the expected shape there, not a wedge.

> **Migrators for releases already on mainnet are not kept.** Each section below is the record of a
> procedure that was run; the migrator code and the era fixtures for it are deleted once the release
> lands. They used to be chained in `tests/TreasuryMigration.spec.ts` so each stayed tested against the
> layout it was written for, but that chain walked from a stale capture through code nobody will run
> again, and every change to a stored layout forced each dead fixture to be updated to keep parsing.
> Re-capturing the live account is stronger evidence anyway: the migration under test is rehearsed
> against the bytes that will actually be migrated. Re-capture `tests/fixtures/treasury-live-*.boc`
> when starting a release.

## Protocol-Set Reward Share

> **Already performed on mainnet, 2026-09-21. Kept as the record of what was run.**
> Code hash `6cd64455cf733d84a56da540b1ad757e966bdbe8146fe32d52c01efc038a8c6c` — the plain
> `Treasury` build — and migrator `0eaf44f5eb2ce666…`, which is
> `upgrade-code-test/AddReleaseFields`. It landed in the window between `participate_since` and
> the validator-set change, with no participation in `open`, so no round held two shares.
> Verified on chain afterwards: `get_treasury_state` returns 28 values, `reward_share` 1799, and
> `total_request_fees` 2,897,390,720 nano — exactly four standing requests at the 724,347,680
> request fee, which is what the two participations held. `deficit`, `borrower_fee`, the rate pair
> and `total_coins`/`total_tokens` were unchanged. `migratorName` is back to `null`, and the
> temporary `readOrDefault` fallbacks in `wrappers/Treasury.ts` are deleted. Do not re-run it: the
> migrator ends its parse with `end_parse()`, so a second run throws and reverts the whole upgrade.

Spec: `docs/specs/2026-09-19-protocol-set-reward-share.md` and
`docs/specs/2026-09-20-prepaid-request-fees.md`.

Removes `borrower_reward_share` from the `request_loan` message and makes it a protocol value the
governor sets. Two stored layouts change: the extension gains `reward_share` (`uint16`) after
`borrower_fee`, and root gains `total_request_fees` (`coins`) after `total_borrowers_stake` — see
*Also in this release* below. The migrator is `wrappers/upgrade-code-test/add_release_fields.fc`, exercised in
`tests/TreasuryMigration.spec.ts` against the live account captured on 2026-09-20 at masterchain
seqno 93890573 — code hash `22d7118ecc29fdab794f99a4111b503e20d995ceec725eca6d6da5808b05acc8`, which
is what this repo compiles at the commit before this release. One step, no chain.

Requests and participations are **not** touched, so the migration needs no quiet window and its cost
does not scale with anything stored. Requests already standing keep the share they were bid at.

### Before sending

1. **Decide the value before you send, not after.** The migrator seeds `1799`, which is the share
   every request on chain was bid at, so the upgrade is economically neutral on landing. If the
   intended policy is different, change the constant in the migrator *or* send `set_reward_share`
   afterwards — not both.
2. **Upgrade the treasury BEFORE the borrowers, not after.** This is a breaking change to
   `op::request_loan`: the 16-bit share is gone, and an old-format message throws at `end_parse`.
   The message is bounceable, so collateral comes back and nothing is lost, but the request does not
   land and the borrower misses the round. Borrowers-first means their new messages hit a treasury
   that still expects the field and are rejected the same way — so either ordering has a window; the
   question is which one you control. Every known borrower must ship the change,
   starting with `HipoFinance/borrower`.
3. **Check what the standing requests were bid at.** A request made before the upgrade keeps the
   share its sender chose, and settles on it. If any of them carries a share above the value being
   seeded, that loan still pays the pool less than the new floor and there is nothing the upgrade can
   do about it — the snapshot is what stops governance repricing a committed bid. `setBorrowerFee.ts`
   lists every request the treasury is holding with the share each carries; read it before sending,
   and wait for an offending round to settle if one shows up.
4. **Tell the borrowers what the value is.** They cannot bid it any more, so they have to read
   `reward_share` from `get_treasury_state` to price a bid at all.
5. **The getter grows from 26 to 28 values**, gaining `reward_share` and then
   `total_request_fees`. Third and fourth time. `club-server` and `gauge` were rolled first; the
   `-1` sentinel and its fallbacks are gone now that no 26-value treasury is left to read, so a
   dry run against a pre-upgrade account degrades to *"not readable across this upgrade"* rather
   than a field diff. That is the cue for the next release to add its own temporary fallback and
   delete it once it lands. Re-read *Changing the shape of a getter*
   above and walk the census: consumers index positionally and assert length, so appending breaks
   them. `wrappers/Treasury.ts` carries a temporary fallback in `getTreasuryState` so `showState.ts`
   and the dry run still read the pre-upgrade contract — delete it once mainnet is upgraded.

### Also in this release

Root gains `total_request_fees` (`coins`), inserted after `total_borrowers_stake`: the GRAM
standing loan requests have prepaid for their rounds' message chains, which `reserve_tokens` and
`burn_tokens` now hold back from an instant unstake exactly as `distribute` and
`calculate_min_coins` already did. The migrator **reconstructs** it by walking `participations`
and summing each one's `size`, so it lands correct rather than at zero: seeding zero would have
left a release firing for each pre-upgrade request with no matching add, permanently consuming that
many later requests' reservations. Watch it in `showState.ts`: it should read one `request_loan`
fee per standing request from the moment the upgrade lands, and return to zero when a round settles
with no requests behind it. See `docs/specs/2026-09-20-prepaid-request-fees.md`.

`retry_distribute` is **removed**, op code `0x6ec00c48` retired and not reused. It re-ran
`distribute` on a round that had already run `decide_loan_requests`, which erased that round's
accepted and accrued requests without refunding them and left `total_borrowers_stake` counting
collateral nothing could release. It had never been run on mainnet. `scripts/retryDistribute.ts` is
deleted with it; the other four retries are unchanged. See
`docs/specs/2026-09-20-remove-retry-distribute.md`.

### Sending

1. In `scripts/upgradeCode.ts`, set:

    ```ts
    const migratorName: string | null = 'upgrade-code-test/AddReleaseFields'
    ```

2. `npx blueprint run upgradeCode`. Read the migrator source it prints in full — it writes two
   fields and walks `participations` to compute one of them — and type its hash back when asked.
3. Approve the dry run only if it reports **exactly two** fields moving: `total_request_fees`
   (`-1 -> N x 724347680`, where N is the number of requests standing on chain) and `reward_share`
   (`-1 -> 1799`). `-1` is the wrapper's "this treasury predates the field" sentinel, not a value
   any treasury holds. Anything else moving means something in this release changed that should not
   have.
4. Verify the code hash that went out is the plain build:
   `6cd64455cf733d84a56da540b1ad757e966bdbe8146fe32d52c01efc038a8c6c`.
5. **Set `migratorName` back to `null`.** Left set, the next upgrade re-carries this migrator, whose
   `end_parse()` re-run guard throws and reverts it — a wasted multisig round.

### After it lands

1. `showState`: `reward_share` reads 1799, `total_request_fees` reads one request fee per standing
   request, and `total_coins`, `total_tokens`, `parent`, `governor`, `halter`, the rate window,
   `deficit` and `borrower_fee` are all unchanged.
2. Delete the temporary `readOrDefault` fallbacks in `wrappers/Treasury.ts` — both of them — now
   that no treasury returning 26 values is left to read.
3. Open the upstream adapter PRs, which need the new shape live before they can be written against
   it.
4. Watch the first `request_loan` from each borrower. This is the breaking half of the release: a
   borrower still sending the 16-bit share bounces, and its loop retries every minute for the whole
   open window.

### Changing it later

`set_reward_share` takes the new value out of 65535 and refuses `65535` itself, which would leave the
pool `max(min_payment, 0)` on every loan. Send it **between rounds**: the value is snapshotted into
each request, so a change mid-round leaves a round holding two different shares, which is the one
case where the sort key is not exactly monotone.

## Accrued Capital Priced at the Bid's Rate

> **Already performed on mainnet, 2026-09-26 03:29:35 UTC.** Code hash
> `f003de4b9ab34a61dd7d70a0a68a5faaf6ac0a8821ff2d720f9fecf8dd71475d`, read back from the account. It
> landed in the gap: round 1790398216 was decided at 02:18:47 and the next round opened at 04:50:20,
> with no `request_loan` for it in between, so no standing bid was repriced. Both sealed-borrower hosts
> logged the switch on their next pass. Still to watch: the first round decided under the new code and
> its recovery (below). Kept as the record of what was run.

Spec: `docs/specs/2026-09-22-price-accrual-at-bid-rate.md`. Announced 2026-09-23 in `CHANGELOG.md`
and `docs/integration.md`; **do not send before 2026-09-26**. The notice is part of the release:
every borrower's pricing changes on the day, and they should all have had the same chance to adapt.

Code only. `decide_loan_requests` scales an accrued loan's `min_payment` by
`(loan_amount + accrue_amount) / loan_amount`, and `recover_stake_result` bounds what it collects at
`reward + stake_amount`. **No migrator, no storage change, no getter change**: leave `migratorName`
at `null`, and the census in *Changing the shape of a getter* does not apply.

| build | code hash |
|---|---|
| deployed (reward-share release) | `6cd64455cf733d84a56da540b1ad757e966bdbe8146fe32d52c01efc038a8c6c` |
| this release | `f003de4b9ab34a61dd7d70a0a68a5faaf6ac0a8821ff2d720f9fecf8dd71475d` |

### Before sending

1. **Send it in the gap after a round is decided.** Once the round being bid has run
   `participate_in_election`, `request_loan` refuses until the validator set changes —
   `elections_end_before + 900` s, 9,092 s today. Upgrading inside that gap means no request made
   under the old rule is decided under the new one. Outside it, a standing request would be decided
   at a price its sender did not bid; `showState.ts` must show no participation in `open`.
2. **Rounds already staked are safe either way.** Their requests carry the `min_payment` their
   collateral was checked against, so the new recovery bound never binds on them.

### Sending

1. Leave `const migratorName: string | null = null` in `scripts/upgradeCode.ts`.
2. `npx blueprint run upgradeCode`. The dry run should show the code-hash change and **an empty state
   diff**; any field under `STATE DIFF` means something else went out with this build.
3. Verify the code hash on chain is `f003de4b...`.

### After it lands

1. **Watch the first decided round.** In `participations`, every accrued request's `min_payment`
   should equal `muldiv(bid, loan_amount + accrue_amount, loan_amount)`, and the loan log shows the
   same value.
2. **Watch its recovery.** Where the scaled promise exceeds the contractual share, the pool books it
   exactly; a borrower whose promise exceeded reward plus collateral gets no `loan_result` and the
   round still settles.

## Borrower-Set Stake Cap

> **Already performed on mainnet, 2026-09-26 08:49:57 UTC.** Code hash
> `54d84afcf4201d5db915cf4cbc16a74f7d50df1ea71aa7e259e2b0fb9e134e59`, read back by both
> sealed-borrower hosts, which switched to sending `max_stake` on their next pass. The round opened at
> 04:50:20 had no request yet, so none was affected. Kept as the record of what was run.

Spec: `docs/specs/2026-09-26-request-stake-cap.md`. Recorded in `CHANGELOG.md` and
`docs/integration.md`. **Breaking for borrowers, deployed when ready**: `request_loan` requires
`max_stake`, so a borrower still on the old format is bounced (collateral returned) and misses rounds
until it updates. The governor chose a changelog entry over a notice period.

Code only. `request_loan` reads a required `max_stake` (0 for no cap), the request cell stores it after
`request_fee`, and `decide_loan_requests` stops a capped loan's accrual at `max_stake - loan_amount -
stake_amount`. **No migrator**: requests packed by the previous code end at `request_fee` and
`unpack_request` reads them as uncapped, whether standing, staked or recovering across the upgrade.
Leave `migratorName` at `null`.

`get_loan_request` grows from eight values to nine, appended. The census in *Changing the shape of a
getter* covers it: the contract's wrapper reads the ninth only when present, so it works against
both codes, and the sdk (fixed in 6.2.0 to read the leading `found` flag it had missed) reads the
ninth only when present too. `borrower` and `sealed-borrower` read request cells from
`get_participation` front to back without an end check, so the trailing field is harmless to them;
`gauge` parses them for its loan metrics and reads it only when present. `poker` skips the request
dicts. The explorer decoders of `request_loan` (the open opentonapi and tongo PRs) gain a variant
with the field, since every body carries it from this release.

| build | code hash |
|---|---|
| deployed (accrual-pricing release) | `f003de4b9ab34a61dd7d70a0a68a5faaf6ac0a8821ff2d720f9fecf8dd71475d` |
| this release | `54d84afcf4201d5db915cf4cbc16a74f7d50df1ea71aa7e259e2b0fb9e134e59` |

### Before sending

1. **Our borrowers first.** `sealed-borrower` on both hosts and the public `borrower` release must
   already switch on the treasury's code hash: send `max_stake` once it is not `f003de4b…`, and not
   before, because the code being replaced refuses a body that carries it. Check both hosts' binaries
   are the switching build. *Done 2026-09-26: both hosts run sealed-borrower `6135ef0`, and borrower
   v2.1.1 is released.*
2. **Send it in the gap after a round is decided**, as for every release that touches the decide
   loop: `showState.ts` must show no participation in `open`. A standing request reads as uncapped and
   is decided as it was bid, but the gap keeps each round's decision under one code, and our daemons
   re-send on their next pass in the new format.
3. `request_loan_fee` moves with `gas::request_loan` and `gas::decide_loan_requests`. Both borrower
   daemons read it live, so nothing needs a config change.

### Sending

1. Leave `const migratorName: string | null = null` in `scripts/upgradeCode.ts`.
2. `npx blueprint run upgradeCode`. The dry run should show the code-hash change and **an empty state
   diff**.
3. Verify the code hash on chain is the one above.

### After it lands

1. **Our first request after the upgrade lands** (not bounced) from each host, carrying the host's
   cap. A bounced `request_loan` from either means that host is not the switching build.
2. **The first request that carries `max_stake`**: `get_loan_request` returns it as the ninth value.
3. **The first capped loan decided**: its `loan_amount + accrue_amount + stake_amount` is at most
   `max_stake`, its `min_payment` is scaled on the capped accrual, and the treasury's balance after
   `process_loan_requests` still holds the excess.

## Auction Floors and Forced Accrual

> **Already performed on mainnet, 2026-09-29 13:02:29 UTC.** Code hash
> `36179377e9cbc69dd7259a76ce67a7a2021ea577a850c8719ef940b6b8f0a9cf`, read back from the account
> (2026-11-17), in treasury transaction
> `ad986fb6d78a059aa0b62c4834c5f9d891ecb8644825af7fa5967d83a42da6d1`, sent by the governor with the
> `AddAuctionFloors` migrator. `min_efficiency` was lowered from 620 to 600 on 2026-10-26; the other
> two floors keep their starting values. Kept as the record of what was run.

Spec: `docs/specs/2026-09-28-auction-floors-and-forced-accrual.md`. Recorded in `CHANGELOG.md`
(2026-09-29) and `docs/integration.md`. Not breaking for the message format, but it changes what a bid
gets: bids below the floors bounce, tight caps are raised, and a capped loan's excess now goes to the
other accepted loans with room instead of staying in the treasury.

Storage changes in two ways, both in one rewrite:

- **A loan config cell** (spec `docs/specs/2026-09-29-loan-config-cell.md`) takes the root's ref slot
  `loan_codes` had. It holds `governance_fee`, `borrower_fee` and `reward_share` (out of the
  extension), `rounds_imbalance` (out of the root), the three floors, and `loan_codes` as its ref.
- **The floors** (`min_efficiency:uint24`, `min_request_stake:uint32`, `stake_cap_floor:uint32`) are
  **required fields**: the layout of this version is fixed and `unpack_loan_config` reads them
  unconditionally.

So the upgrade carries a **migrator**, `wrappers/upgrade-code-test/add_auction_floors.fc`. It builds
the loan config with the floors' starting values below, so they are in force from the first request
after the upgrade. It rewrites the root and the extension without the moved fields, and moves
everything else through untouched: `participations`, `loan_codes` and the extension's code dicts go as
opaque refs, so every round's loan address resolves as before. The getter tuple does not change shape
beyond the three appended floors. `tests/TreasuryMigration.spec.ts` runs it against the mainnet account captured on
2026-09-28 at masterchain seqno 95592649. It replaces the reward-share migrator, whose release is on
chain. The dry run's state diff is exactly the three floors, `absent` before and the starting values
after.

| build | hash |
|---|---|
| deployed (stake-cap release) | `54d84afcf4201d5db915cf4cbc16a74f7d50df1ea71aa7e259e2b0fb9e134e59` |
| this release | `36179377e9cbc69dd7259a76ce67a7a2021ea577a850c8719ef940b6b8f0a9cf` |
| migrator `AddAuctionFloors` | `aa2554e6bed374ab9ec8fe9b95220f87e61fbc3bd0e98d8535dec14b2be5eb11` |

Wallet, parent, collection, bill, loan and librarian hashes are unchanged. The new helpers live in
`treasury.fc`, not `utils.fc`, because the assembler numbers every function and global declared there
in order, used or not, and a used one is called by its number. So a declaration added to `utils.fc` can
renumber another contract's code and move its hash.

### Before sending

1. **`accepted` and `accrued` are internal, and no reader parses either any more.** `accepted` is
   keyed by 416 bits now (room per GRAM, then address), and a 256-bit parse of it throws. The governor
   decided both are the loan decision's working state rather than an interface (`accrued` holds the
   decided loans only until `process_loan_requests` sends their stakes), so every reader stopped
   parsing them ahead of this release: the contract's wrapper keeps both as opaque cells, `showState`
   and `setBorrowerFee` no longer list them, `sdk` and `gauge` keep them opaque (gauge's
   `total_accepted_*` and `total_accrued_*` series are gone), `mcp` dropped `acceptedLoans`, and
   `borrower` and `sealed-borrower` load them as raw cells. `sealed-borrower` did read `accepted`
   (outcome, rivals, missed-bid check) and now reads only `staked` and `recovering`, waiting out a
   round still `distributing`. Confirm the released `sdk`, the deployed `gauge` and both hosts'
   `sealed-borrower` are those builds. (`accepted` is stored non-empty only when a decide chain
   continues mid-accrual, which today's 2-5 requests never do, so an old reader would rarely meet one,
   but "rarely" is not what an interface should promise.)
2. **`get_treasury_state` grows from 28 values to 31, appended.** Run the census above. As of this
   writing `poker` guards `len < 26`, `gauge` `fields < 24`, and `club-server` reads longer tuples with
   its newest layout, so none breaks; the contract's wrapper reads the three only when present.
3. **Send it while no participation is `distributing`.** That state lasts only the seconds of a decide
   chain after `participate_since`; a chain split across the two codes would walk an `accepted` dict
   keyed one way with code that expects the other. Unlike earlier releases, an `open` round is fine
   and needs no gap:
   - A standing request keeps everything it was stored with. The floors are checked only in
     `request_loan`, so a request already in the book is never refused, and its `max_stake` is not
     raised.
   - The new code only changes where the leftover goes. What a capped loan cannot take goes to
     accepted loans with room, at each loan's own rate. That changes how much a loan gets, never the
     price it bid, and standing requests with room get more capital, not less.
   - A request sent after the upgrade meets the floors.

   Avoid the minutes around a round's recovery too. A recovery chain straddling the upgrade is safe,
   because participations do not change layout, but there is no reason to test that.
4. `request_loan_fee` moves with `gas::request_loan` (48000 → 50000) and `gas::decide_loan_requests`
   (22000 → 24000). Both borrower daemons read it live. The other lending handlers each pay one more
   cell load to open the loan config, and are still covered by their constants. Operations that do
   not lend got cheaper: `gas::burn_tokens` and `gas::send_unstake_all` cover their ops again, so
   their `_cost` twins are gone. The frozen values themselves are untouched, and so is the Wallet.
5. **A future migrator that adds a loan code** writes it into the loan config's `loan_codes` ref,
   not into the root.

### Sending

1. Set `const migratorName: string | null = 'upgrade-code-test/AddAuctionFloors'` in
   `scripts/upgradeCode.ts`, and have every signer read the migrator source and check its hash
   against the one above.
2. **Re-check the starting values** in the migrator against the election of the day, and change them
   there if it has moved (its hash then changes: publish the new one):

   | floor | value | set against (2026-09-28) |
   |---|---|---|
   | `min_efficiency` | 620 | break-even ≈ 656 at current yield, which moves about ±1% a round: ~5% under it |
   | `min_request_stake` | 680000 | smallest elected stake 754,342, rising ~500 a round, with one +8% step seen: ~10% under it |
   | `stake_cap_floor` | 2500000 | per-validator limit 3,069,498, which swung 2.86M–3.21M in mid-September: ~12% under the lowest |

   Err low. A floor set too high refuses honest bids and leaves capital unlent; one set too low only
   narrows a margin that is wide anyway, because the attacks sit far away (caps near 1,000,000, bids
   at efficiency 0). At 620 a never-elected loan still pays about 96% of what its capacity would have
   earned. The smallest elected stake and the per-validator limit are in sealed-borrower's per-round
   log line (`Elected stakes from round(s)`).
3. `npx blueprint run upgradeCode`. The dry run should show the code-hash change and a state diff of
   exactly `min_efficiency`, `min_request_stake` and `stake_cap_floor`, from `absent` to the values
   above.
4. Verify the code hash on chain is the one above, and set `migratorName` back to `null`.

Afterwards the floors are the governor's to keep current with `npx blueprint run setAuctionFloors`:
check them monthly, or when yield moves by more than ~5%, and expect to change them a few times a year.

### After it lands

1. `showState.ts` shows the three floors.
2. **The first request after the upgrade** from each of our hosts lands: our bids sit above
   620 and above 680,000 of loan + collateral, and our caps (~3.07M) are above the cap floor.
3. **The first round decided**: no capital idle unless every accepted loan is at its cap, and a cap
   that was sent below the floor reads back from `get_loan_request` as the floor.

## Repoint the Burner

Spec: `docs/specs/2026-08-31-borrower-fee-hpo-burn.md`, which anticipated this exact upgrade under
_Why the burner address is a constant and not a stored field_ — "replacing the address later requires
a treasury upgrade". This is that upgrade being spent, once.

One constant changes and nothing else:

```
const int burner::addr = 0x063c...8597;   ;; EQAGPJMxJ73OLpHUgQhI5YeQe2ZuAuUQ-4f_zfN4rV2Fl6Jp
const int burner::addr = 0xdc8d...5030;   ;; EQDcjZDWvotoVE0X4HSdt2pR3b2sBZ4XikzSVSdPiqdQMLRK
```

**There is no migrator and no storage change.** `burner::addr` is compile-time, so the treasury's
`c4` is untouched, the getter tuple keeps its 26 values, and no reader anywhere needs anything — this
is the one upgrade in this file that the census section does not apply to. Leave `migratorName` at
`null`.

The reason for the move is on the burner's side: the first burner had no `set_code`, so improving it
meant redeploying it, and the address moved with it. The replacement is upgradable in place, which is
what should stop this section from being needed a third time. See the sibling repo's
`4629667`.

### Why the diff is exactly one constant, and how that was shown

Not asserted — reproduced. Reverting `burner::addr` alone and rebuilding gives
`430d16608514e5b924e6abc8621820dc4b5328baab456a71fc114e2e6d978dd6`, which is byte-for-byte the code
hash on chain. So the release is the deployed treasury plus the new address and nothing that drifted
into the working tree beside it:

| build                             | code hash                                                          |
| --------------------------------- | ------------------------------------------------------------------ |
| deployed / old address rebuilt    | `430d16608514e5b924e6abc8621820dc4b5328baab456a71fc114e2e6d978dd6` |
| this release                      | `22d7118ecc29fdab794f99a4111b503e20d995ceec725eca6d6da5808b05acc8` |

Worth doing on any constant-only release. It is cheap, and it is the only check that distinguishes
"I changed one line" from "I changed one line and shipped whatever else was open".

### Before sending

1. **Confirm the new burner is the code you think it is.** Build the sibling repo (`npx blueprint
   build Burner`) and compare its hash to the account's `code_hash` on chain. On 2026-09-09 both were
   `Xt0fOmGJm+czrkKAeT3c+2Qvmx5fi20dPk5ESNsOIi8=`. An address alone proves nothing here; the treasury
   is about to send it money on every recovery.
2. **Confirm it still takes the fee as a payment.** The treasury needs exactly one thing from the
   burner and it is not a handler: `op::take_borrower_fee` must fall through to the payment branch,
   and the treasury must stay absent from the `from_route?` change-detector that suppresses a cycle.
   Both hold in the deployed code — check them rather than assuming, because a burner that classified
   the treasury as returned change would bank every fee and never burn it, silently.
3. **Check it is warm.** `get_burner_data` should show discovered `hgram_wallet` and `hpo_wallet` and
   a non-zero `total_burned`; `get_progress` should show `hgram_pending` and `hpo_pending` at zero.
   On 2026-09-09 it had run one full cycle (2.01 GRAM in, 265.05 HPO burned) with both wallets known,
   so the first fee after the repoint starts a swap immediately instead of paying for discovery.
4. **Check the old burner is idle before you strand it.** `get_progress` on
   `EQAGPJ...l6Jp`: both pending amounts must be zero, or a leg is mid-flight and repointing leaves it
   for a poke that nothing will send. It read `0, 0` with 5 deposits, 4 swaps and 4 burns behind it.
5. **No quiet window is needed.** Nothing here scales with stored requests and no layout changes, so
   `total_borrowers_stake` does not have to be zero. The upgrade can go out at any point in a round.

### Sending

1. Leave `const migratorName: string | null = null` in `scripts/upgradeCode.ts`.
2. Run it. **The dry run should show a code-hash change and an otherwise empty state diff** — that is
   the whole acceptance test. Any field appearing under `STATE DIFF` means something other than the
   constant went out with this build; stop and find it.
3. Verify with `showState.ts` that `total_coins`, `total_tokens`, `parent`, `governor`, `halter`, the
   exchange rate, `deficit`, `borrower_fee` and the rate window are all unchanged, and that the code
   hash is now `22d7118e...`.

### After it lands

1. **Watch the first loan recovery.** That is the only event that exercises the change. The fee
   should arrive at `EQDcjZ...MLRK` and `total_received` there should rise by it. Until a round
   settles, nothing about this upgrade is observable on chain.
2. **Retire the old burner.** It keeps whatever balance it holds (1.004 GRAM on 2026-09-09) and will
   never be paid again. Per the sibling repo's runbook, the tool for emptying a burner you are
   retiring is `withdrawGram` with the sweep option — **not** `rescue`, which stops early when
   nothing is stuck and is meant for a dead route.
3. **Find the other payers and the other trackers.** Grep `~/code/HipoFinance/` for the old address
   rather than reasoning about who cares; this is the cost the burner repo redeployed to stop paying.
   Done on 2026-09-09, and the result was not what was assumed:

   - `dimension-adapters/fees/hipo` needs **nothing**. It takes the burn from the treasury's own
     repayment log (`v[6]`), not from the burner's balance, so it follows the fee and not the
     address. Worth knowing before anyone opens a reflexive upstream PR.
   - `hpo-trader` is a **second payer into the burner**, not a tracker — it routes realized arb and
     peg profit there. Its spec still names the old address. Not yet implemented when this landed,
     so it is a spec correction rather than a break, but it is money that would otherwise go to a
     retired contract.
   - `burner/wrappers/addresses.ts` still held the old address, which is what the burner's own
     scripts point at.

   The general shape: a **tracker** keyed on the treasury survives this, a tracker keyed on the
   burner does not, and a **payer** is the case that actually loses money — the retired burner still
   works, so a stale payer silently splits the burn across two addresses instead of failing.

## Soft Close of the Loan Auction

> **Already performed on mainnet, 2026-11-22 09:33:56 UTC** (treasury transaction
> `5737e9bb9915720c11ee5fe1a37d46f9545f74afaaebd710e6f4ff916b4509c8`, code hash `5f22ab65…`, no
> migrator). Kept as the record of what was run.

New bids stop four hours before `participate_since`. A bid in the last 15 minutes before the close
moves the close 15 minutes past it, never past `participate_since`. After the close a borrower may
only shrink its own standing request. Spec: `docs/specs/2026-11-17-soft-close-four-hours.md`.

**No layout change and no migrator.** The stored close lives in the open participation's
`stake_held_until` slot. The live code always packs that slot as 0 for an open round, and 0 means
"not extended".

The live treasury runs the Auction Floors code, `36179377…`. That was checked against the
account's code on chain on 2026-11-17, and it is what `85e7777` builds. So this upgrade starts
from the floors layout and needs no migrator.

If the live hash is not `36179377…` when you send, stop: the starting point is different.

### Before sending

1. **Time it outside a round's close window.** The upgrade must not land between B
   (`participate_since − 4 h`) and `participate_since` of the next round. If it did, that round
   would become shrink-only at once, and a borrower that hasn't bid yet would be shut out. The
   safe window is from `participate_since` until four hours before the next one.
2. **Roll the senders first, or together:**
   - `sealed-borrower` and `borrower` must send their bid before the close (`get_auction_close`),
     not before `participate_since`;
   - to compete they must watch the book until the close and answer;
   - after the close they shrink when withdrawals make their loan too large. Re-read the book
     right before a shrink: its key may not pass another request.
   - An old daemon that sends late is refused (201) and bounced, so it loses its round, not its
     collateral.
3. **Readers of `get_participation`.** The shape is unchanged. Only an open round's last value
   changes meaning: it is now the stored close, where it used to be 0. Grep
   `~/code/HipoFinance/` for `stake_held_until` / `StakeHeldUntil` / `stakeHeldUntil` and confirm
   that each reader looks at it only for rounds past `open`:
   - `poker` reads it only in state `held` (`poke/due.go`), so it is fine.
   - `borrower` and `sealed-borrower` `process.go` read it only in `held`.
   - `gauge` exports the raw value; its `TreasuryRoundStuck` alert looks only at states 3–5.
   - `mcp` will show the stored close as `stakeHeldUntil` for an open round.
   - **`website`** `src/components/app/Model.ts` `unstakeBestRemain` reads `stakeHeldUntil` of the
     lowest participation without checking its state. When the open round is the only one, the
     page would show "receive GRAM in 15m" from S. Display only, and rare: fix it to skip rounds
     in state `open`.
4. Add `get_auction_close` to the sdk wrapper (it is in `wrappers/Treasury.ts` here).

### Sending

Leave `migratorName` null. The dry run should show only a code-hash change.

### After it lands

1. Call `get_auction_close` for the next round: status 0 or 1, `base_close` four hours before
   `participate_since`.
2. Watch the first round's bids: each extension shows as a later `close`. Afterwards, check that
   `stake_held_until` of the staked round holds the real hold time.

## Deposits Priced After the Owing Rounds

> **Already performed on mainnet, 2026-11-28 05:36:45 UTC** (treasury transaction
> `e327deb4e4d5e382d8f6e4f315b738aebaeb1110e117dec941ba48f732fdddc4`, code hash `e968bebe…`,
> migrator `upgrade-code-test/AddPendingTake`). Kept as the record of what was run. The spec is not
> published.

A deposit mints at the price after the rounds that still owe their reward settle:
`tokens = coins × total_tokens / (total_coins + P_net)`. `P` is the sum of the `pending_take` stored in
each participation from `distributing` to `recovering`. A deposit is refused with exit code 111 while a
participation is `distributing`. The `instant_mint` flag and `set_instant_mint` are gone, and so are
deposit bills. Deferred unstakes are unchanged.

**The layout changes, so a migrator is needed.** `AddPendingTake` (`wrappers/upgrade-code-test/add_pending_take.fc`)
does two things in one rewrite:

1. It appends `pending_take:Coins` to every participation record, in every state. A round that owes its
   reward (`distributing` to `recovering`) gets the sum of `min_payment` over its accrued, staked and
   recovering requests, as stored with the loan. Every other round gets 0. A request still in
   `accepted` is not counted: the new `decide_loan_requests` adds it when it enters accrued.
2. It drops the `instant_mint` bit from the root.

It **throws, and the upgrade reverts whole, unless `total_staking` is 0**: no deposit bill may still be
waiting for `mint_tokens`. It has been 0 since `instant_mint` was turned on on 2026-08-15. Its `end_parse`
calls are the re-run guard: against storage that already has the new layout it throws. Its reverse,
`remove_pending_take.fc`, went back to the Soft Close layout (`5f22ab65…`). Both were deleted on
2026-12-10, after two later releases.

The live treasury ran the Soft Close code, `5f22ab65…`. If the live hash is not that when you send, stop:
the starting point is different.

### Before sending

1. **`poker` first.** It must run `c164cf8` or later, which accepts the trailing `pending_take` field of a
   participation record. It was deployed on 2026-11-28 at 05:00 UTC, before the upgrade. Roll it out before the
   layout changes, so it never reads a record it cannot parse.
2. **Time it away from a settlement and away from the decide window.** The migrator counts what is stored
   when it lands, and a round in `distributing` is still deciding its loans, so do not send around
   `participate_in_election`. Gas grows with the requests in the owing rounds, so check the dry run's
   gas.
3. **Set `migratorName`** in `scripts/upgradeCode.ts` to `AddPendingTake`.
4. **Other readers.**
   - The sdk (8.1.0) parses participations without `endParse`, so it is unaffected. It has no
     `getPendingTake` yet.
   - `get_treasury_state` still returns 31 values; the `instant_mint` slot is always true.
   - The website should quote deposits with `get_pending_take` (see `docs/integration.md`).
   - Nothing may send `set_instant_mint` (0x535b09d2) any more. It is retired and never reused.

### Sending

The dry run must show:

- the code hash changing from `5f22ab65…` to `e968bebe…`;
- `pending_take` lines for the owing rounds, absent before and present after: 1,680.348433080 GRAM for
  round 1795772168 and 3,553.767515430 GRAM for round 1795837704;
- `total_staking` 0.

**Name the return address.** The upgrade message's return address must be the governor. `upgrade_data`
sends its gas excess there with `ignore_errors`. The script used to default it to the sender's own address,
and a multisig sender has none, so the 2026-11-28 upgrade stored `addr_none`, the excess was dropped and
about 0.998 GRAM stayed in the treasury as surplus. It is not in `total_coins` and can be withdrawn as
surplus. `scripts/upgradeCode.ts` now passes the governor as `returnExcess`. It aborts while a governor
handover is pending, since an accept landing just before the upgrade would send the excess to the old
governor, and when a signer with a known address is not the governor.

Do not start a governor handover while an upgrade order is being prepared or is open. An order sent
from the old governor's multisig after the handover is refused (`access_denied`) and changes nothing.
The case that misroutes is an order prepared while the old governor was governor but sent from the new
governor's multisig after the handover: its return address names the old governor, so the excess goes
there.

### After it lands

1. The code hash is `e968bebe…`.
2. `get_participation` parses for every round, and `get_treasury_state` returns 31 values with
   `total_staking` 0.
3. `get_pending_take` answers `(P_net, deciding)`. `P_net` equals the sum of the stored `pending_take`
   of the owing rounds, less the governance fee; on 2026-11-28 that was 5,234.115948510 GRAM, `deciding`
   false, governance fee 0.
4. The first deposit afterwards mints exactly `muldiv(coins, total_tokens, total_coins + P_net)`: 1 GRAM
   gave 0.828816143 hGRAM (the old rule would have given 0.829298080).
5. `poker` and `fleet-borrower` read the new state without errors.
6. The surplus left by the missing return address can be withdrawn with `withdraw_surplus`.

## The Seat Fee

> **Already performed on mainnet, 2026-12-04 12:38:49 UTC** (treasury transaction
> `c333306035c6437cc80f7a25f5cc4729c1369c22477e0da37b8bb12efd87b492`, code hash `b8a49e87…`, no
> migrator; gas excess 0.998864932 GRAM returned to the governor). Specs `docs/specs/2026-12-01-seat-fee.md`
> and `docs/specs/2026-12-02-explicit-seat-fee.md`. Kept as the record of what was run.

A flat seat fee per staked loan, set by the governor with `set_seat_fee` and sent to a separate recipient
at settlement. Every `request_loan` states the fee it agrees to (an optional field after `max_stake`, absent
read as 0) and is refused with exit 112 unless it equals the fee the request will store. The fee's value
changes only in the fee-change window, while no normal bid can land (exit 113 otherwise).
`get_treasury_state` returns 33 values (31: `seat_fee`, 32: `seat_fee_recipient`); `get_loan_request`
returns 10 (the request's `seat_fee` last).

**No migrator.** `loan_config` and every request read their new trailing fields tolerantly, so the live
storage parses unchanged: the dry run showed the data hash unchanged and only `seat_fee` (0) and
`seat_fee_recipient` (none) appearing in the state. The fee starts at 0, so nothing changed for anyone on
the day. Rollback was `upgrade-code-test/StripSeatFee` back to `e968bebe…`, deleted on 2026-12-10. The seat fee
auction's rollback, `StripSeatAuction`, returned to this release and is deleted since that upgrade landed.

### Before sending

1. **Borrowers first.** `fleet-borrower` v2.4.0 on both hosts (2026-12-04 08:14/08:15 UTC) and the public
   borrower v2.5.0 read the fee and state it when it is above 0. Older borrowers keep working while the fee
   is 0.
2. **Readers.** poker and gauge check only a minimum field count; club-server, the sdk (8.3.0 reads the
   request's `seatFee`), the jackpot and DefiLlama read by position. `TreasuryStateShapeChanged` fires until
   gauge's and poker's expected count is 33.
3. **Timing.** Away from a settlement and from `participate_in_election`.

### After it lands

1. The code hash is `b8a49e87…`; the source is verified on verifier.ton.org.
2. `get_treasury_state` returns 33 values with `seat_fee` 0; `get_loan_request` returns 10.
3. Deposits after it succeeded (13:43:26 and 13:49:27 UTC).
4. Both fleet-borrower hosts logged the new code hash with seat fee 0 by 12:45 UTC.
5. **Before raising the fee:** fleet-borrower's yield reading must learn the fee, outside borrowers set
   `borrow.max_seat_fee`, and the governor changes it in the fee-change window (`scripts/setSeatFee.ts`).
6. **Raised to 10 GRAM** on 2026-12-06 at 09:28:55 UTC with `scripts/setSeatFee.ts` (fleet-borrower v2.4.1
   counts the fee since 2026-12-04). `get_treasury_state` index 31 reads 10 GRAM and index 32 the recipient;
   round 1796624136 is the first whose loans pay it.
