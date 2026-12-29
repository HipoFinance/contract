# Hipo Contracts

Hipo is a decentralized liquid staking protocol on the TON blockchain. Users deposit GRAM
(the network coin, recently rebranded from TON) and receive hGRAM jettons (formerly hTON);
the pooled coins are lent to validators ("borrowers") each validation round, and rewards
accrue to the hGRAM exchange rate.

> Terminology: GRAM = the coin, hGRAM = the jetton. The network itself is still called the
> TON blockchain. Use GRAM/hGRAM everywhere; only `contracts/imports/stdlib.fc` (vendored)
> and historical documents keep the old TON/hTON names.

Read [docs/architecture.md](docs/architecture.md) before changing any contract — it explains
the contracts, the validation-round state machine, and the protocol invariants that changes
must preserve. Flow-by-flow message diagrams live in `graphs/` (build with
`make build_graphviz && make graphs`). Message schemas for integrators are in
`docs/integration.md` and `contracts/schema.tlb`.

## Commands

- Build contracts: `npx blueprint build` (FunC → `build/`)
- Test all: `npm test` (Jest + @ton/sandbox; the suite is large and slow). Prefer this over
  `npx jest` or `npx blueprint test`: it runs `pretest`, which type-checks first. Those two skip
  npm scripts entirely, so a type error sails past them — jest and eslint both pass on code that
  `tsc` rejects, which is how one reached a deploy script.
- Test one file: `npx jest tests/Wallet.spec.ts` (no type-check; run `npm run typecheck` as well)
- Type-check: `npm run typecheck` — `tsc --noEmit`, about 2s
- Everything, before a deploy: `npm run check` (type-check, then lint, then tests)
- Mainnet scripts: `npx blueprint run <script>` — requires `blueprint.config.ts`, which is
  gitignored (it holds an API key); create your own from `@ton/blueprint`'s `Config` type.

## Working on changes

The contracts are deployed on mainnet (addresses in README.md) and hold user funds. Changes
must consider upgrade compatibility of stored data (see `scripts/upgrade_treasury.md`) and
gas costs (`MaxGas.spec.ts` / `MinGas.spec.ts` must stay green).

For any new feature or behavior change, run the `/spec` skill first: it interviews the
requester, records a short spec in `docs/specs/`, and only then moves to implementation.

## Names

Behrang's rule (2026-12-14): names in code, comments, commit messages and the changelog are whole
words that say what the value is, in the style the code already uses.

- No abbreviated names (`part_w`, `rate_prev`, `phi_17`, `f_e`) and no one-letter symbols from a
  spec's formulas (`L`, `S`, `T`, `W`, `m′`, `F′`), in comments as well as in identifiers. Write
  `pricing_rate`, `previous_measured_rate`, `stake_ceiling`, "the loan", "the collateral".
- Reuse the name the code already has for the same thing: `loan_amount`, `stake_amount` (the
  collateral), `accrue_amount` (the top-up), `min_payment`, `seat_fee`, `max_stake`, `min_loan`.
- The short forms the code has always used stay: `addr`, `msg`, `op`, `query_id`, stdlib names.
- A spec may keep symbols in its Formula parameters table, as the `/spec` skill asks. Code, comments
  and commits written from that spec spell each symbol out.

## Agents and orchestration

Hard reasoning goes to `team:deep-reasoner` and fully specified edits to `team:fast-worker`, the
shared agents of the `claude-team` plugin; this repo has no agents of its own. Keep orchestration
and final review in the main session. For larger multi-step tasks the user opts into, the saved
`orchestrate` workflow (`.claude/workflows/orchestrate.js`) plans with `team:deep-reasoner`, routes
each step to the right agent, and verifies the result; run it with
`Workflow({name: "orchestrate", args: "<task>"})`.

## Risk and money paths

Risk: `all-tier-3`. Every change to code here gets the deepest review: the two money audits and the code review, without being asked.
The list is `.claude/money-map.txt`, read by the team's review (`team:risk-review`); how it works is
in `specs/review-depth.md` of the `claude-team` repo. Add a line there when you add a new way to pay or a new
balance.

## Review focus

The angles a code review takes here. First version from the team's design, for Behrang to correct.

- Invariants: what must stay true of balances, rounds and loans after every message.
- Storage and upgrade compatibility: the stored layout, and an upgrade from the live version.
- Gas and bounce: enough gas on every path, and what a bounced message leaves behind.
- TON's transaction rules, not only the contract's logic (Behrang, 2026-12-24, after the storage-debt
  freeze report). A transaction runs storage, credit, compute, action and bounce phases. For a bounceable
  message the storage phase runs before the credit phase, and the credit phase does not pay an old debt.
  For a non-bounceable message the credit phase runs first. Check the send modes the same way. Ask of
  every message what happens when its destination already exists with storage debt, is frozen, or is
  uninit:
  - An active account freezes when its debt passes 0.1 GRAM.
  - A frozen account whose state still hashes to its address is stored back as uninit, keeping its debt.
    An uninit account cannot freeze, but a message carrying its StateInit redeploys it, and a bounceable
    one leaves the debt in place, so the next storage phase can freeze it again.
  - An uninit or frozen account is deleted once its debt passes 1 GRAM with nothing left on it.
  - A message carrying a matching StateInit unfreezes a frozen account, unless that state holds libraries: from
    global version 18 such a message cannot be sent, so a frozen Librarian cannot be restored.
  Only masterchain accounts (the Loans, the Librarian) can build such a debt in days.
- The elector is part of the attack surface. It answers with bounceable messages and drops every bounced
  message, so coins it sends to an account that cannot take them are lost for good. Test against the live
  elector code.
- Accounts the protocol deploys at a predictable address, the Loans above all, can be created first by
  anyone.
