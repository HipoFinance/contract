# Threat model

## What this project does and where untrusted input enters

Hipo is a liquid staking protocol on the TON blockchain. Users deposit GRAM (the network's coin) and receive hGRAM, a
jetton. The treasury lends the pooled coins to validators ("borrowers") for one validation round at a time. The contracts
are live on mainnet and hold user funds. `docs/architecture.md` explains the flows and the invariants.

Every internal message to any of the contracts is untrusted: its sender, value, body, bounce flag and StateInit. Anyone can
also create an account at a predictable address before the protocol does. Contracts talk by asynchronous messages, so
messages of other users can arrive between two steps of one flow.

## Components that matter most / least

- Most: `contracts/treasury.fc` (accounting, the loan auction, round state, governance), then `loan.fc`, which holds a loan
  on the masterchain and talks to TON's elector.
- Also in scope: `parent.fc`, `wallet.fc`, `collection.fc`, `bill.fc`, `librarian.fc` and `contracts/imports/utils.fc`.
- Lower: `scripts/`, `wrappers/` and `tools/`. A person of the team runs them. A script that builds a wrong
  transaction is still worth a report.
- Out of scope: `contracts/imports/stdlib.fc` (vendored), the elector code under `wrappers/elector-test`, test-only
  contracts under `wrappers/`, and npm advisories in development dependencies.

## How to exercise it

`tests/*.spec.ts` run on `@ton/sandbox`, a local TON emulator, and need no network. Run one with
`npx jest tests/Loan.spec.ts`. `tests/helper.ts` has the setup helpers, and `docs/integration.md` with
`contracts/schema.tlb` has the message formats. A good reproducer is a new spec file that checks the loss with numbers.

## What to look for

- `total_coins`, `total_tokens` and the counters of pending amounts drifting from the coins the treasury holds.
- A change of the hGRAM rate that lets one user take other users' coins.
- A message that fails half way (out of gas, a failed action, a bounce) and strands coins, tokens or a round.
- Fees paid in advance that do not cover the messages they are meant for.
- Accounts with storage debt, frozen accounts, and accounts created early by someone else.
- A round that can't settle, or an auction whose rules can be bypassed.

## How you rate severity

- Critical: stakers or the protocol lose principal, or funds are frozen for good.
- High: rewards can be stolen, funds are frozen for longer than one validation round, or a borrower's collateral is taken
  without cause.
- Medium: a bounded leak of value, a rare case where a user loses funds, or cheap griefing that costs stakers a round's
  rewards.
- Low: anything smaller, and any attack that costs the attacker more than half of what others lose.

## Anything to leave alone

- The governor and the halter are trusted for their documented powers, such as upgrading code or setting fees. Report a key
  that can do more than its documented role.
- Attacks that need control of TON's configuration or of its validators' consensus.
- Users who lose only their own coins through a message that no Hipo app sends.
- Issues already in the audit reports at https://github.com/HipoFinance/audits.
