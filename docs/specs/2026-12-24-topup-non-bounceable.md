# topUp.ts: a non-bounceable option

**Status:** implemented

## Problem

`scripts/topUp.ts` sends GRAM with op `top_up` through Blueprint's sender, and Blueprint always sends
bounceable. On a masterchain account whose storage debt is already over `freeze_due_limit` (0.1
GRAM), a bounceable message runs the storage phase before the credit phase, so the account freezes
before the top-up is credited. That is how DeDust's CPMM v2 library account froze on 2026-12-24.
Hipo's Librarian publishes the library code of every hGRAM wallet, bill and collection. The run-book
page `alerts/LibrarianFrozen.md` tells the owner never to use `topUp.ts` once the Librarian is
freezable, and to use a wallet app instead. The owner has no tested script for that case.

What Blueprint 0.45.0 does with the bounce flag, read from `node_modules/@ton/blueprint/dist`:

- `SendProviderSender.send` drops `args.bounce`, with a warning, and passes the destination
  `Address` on.
- TON Connect (`TonConnectProvider`) sends `address.toString()`. TON Connect wallets take the bounce
  flag from the address form.
- Deeplink (`DeeplinkProvider`, via `tonDeepLink`) puts `address.toString({ testOnly, urlSafe })` in
  the `ton://transfer/` link, and wallets take the flag from that form.
- Mnemonic (`MnemonicProvider`) builds the message itself with `bounce: true`, whatever the address.

## In plain terms

Topping up a contract means sending it GRAM. A transfer can be "bounceable", which means the coins
come back if the contract rejects them, or "non-bounceable". For a contract that owes storage, the
difference decides whether the transfer rescues it or kills it. A bounceable transfer first charges
the debt, and if the contract can't pay, it is frozen on the spot, before the new coins land. A
non-bounceable transfer lands the coins first and then charges the debt, so it pays it, as long as it
is larger than the debt. A smaller one goes to the debt and the contract still freezes, and a contract
that is already frozen and still owes more than 1 GRAM is deleted. Neither kind unfreezes a frozen
contract.

Our top-up script can only send bounceable transfers. This change adds a question to it: send
non-bounceable? With yes, the script hands the wallet the address in its non-bounceable form, so a
wallet connected through TON Connect, or opened through a `ton://` link, sends non-bounceable. A
mnemonic wallet in Blueprint cannot send non-bounceable at all, so the script refuses there rather
than send something that looks safe and isn't.

Nothing changes for stakers, borrowers or integrators: this is an owner's script, and no contract
changes. The main risk is a wallet app that ignores the address form and sends bounceable anyway.
That is why the script prints the form it sends and the run-book says to try a new wallet app on
testnet first.

No decisions needed beyond approval: see Open questions.

## Definitions

**Concepts**

- *Bounceable form*, *non-bounceable form*: the two user-friendly spellings of one address. The flag
  sits in the first byte, so a masterchain address starts with `Ef`/`kf` (bounceable) or `Uf`/`0f`
  (non-bounceable). The flag is not part of the address itself: `Address.parse` drops it, and
  `Address.toString()` writes the bounceable form unless told otherwise.
- *Freezable*: an active account whose storage debt would pass `freeze_due_limit` at its next
  storage phase. gauge publishes the moment as `hipo_account_freeze_at_seconds`.

## Decision

1. `topUp.ts` asks one more question, after the amount: `Send non-bounceable? [yN]`. The default
   stays bounceable, as today, because a non-bounceable top-up to a mistyped address that does not
   exist leaves the coins there instead of returning them. `y` or `yes`, trimmed and in any case,
   means yes; anything else means no. With yes, the address must be in a friendly form: a raw address
   has no checksum, so a typo in it would leave the coins on a wrong account. (Added after the audit.)
2. With yes, the destination handed to the sender is the parsed address with its `toString` fixed to
   the non-bounceable form: every call, with or without options, returns
   `toString({ ...options, bounceable: false })`. It is still an `Address`, so `equals`, `hash` and
   `workChain` work, and the wallet message is built from its parts. TON Connect and deeplink then
   carry the `Uf…` form.
3. With yes and the mnemonic sender, the script refuses before it sends, and says why: Blueprint
   hard-codes `bounce: true` there. It tells the owner to run with `--tonconnect` or `--deeplink`.
   The sender kind is read from the sender's provider: only a `TonConnectProvider` or a
   `DeeplinkProvider` is accepted, and anything else, the `MnemonicProvider` and a provider that cannot
   be read among them, is refused. This depends on Blueprint's internals, so a test pins it.
4. The script's first line names the network (`Network: mainnet`), because a `blueprint.config.ts`
   that names a network makes Blueprint skip its network question; `--testnet` on the command line
   overrides it. On mainnet and testnet the script also refuses, on both answers, a friendly address
   whose testnet flag does not match the network (a `kQ`/`0Q`/`kf`/`0f` address on mainnet, or a plain
   one on testnet). A raw address has no flag and is not checked. (Both added after the first testnet
   trial ran as mainnet with a testnet address.) The confirmation line names the
   form and the network, for example `Send 85 GRAM to Uf-Khrz…PiQ (non-bounceable) on mainnet ? [yN]`, and after sending the script prints the
   explorer link, so that the owner can check that the incoming message shows `bounce: false`. Before
   the confirmation, a non-bounceable top-up warns that the amount must be larger than the storage
   debt, that on a frozen account more than 1 GRAM left deletes it, and that it does not unfreeze a
   frozen account. (Added after the code review.) On testnet the
   line shows the test-only spelling (`0f…`) while Blueprint's TON Connect sender passes the plain one
   (`Uf…`); both are non-bounceable, and bounceable sends already behaved this way.
5. Rejected: building and signing the wallet message in the script with `@ton/ton`. It would work for
   a mnemonic, but the script would then hold a secret key outside Blueprint, and the run-book's
   owner uses TON Connect anyway. Rejected: changing the run-book's advice to "any wallet app"
   without a script: no tested path is what this fixes.

## Changes

- `wrappers/nonBounceable.ts` (new): `nonBounceable(address: Address): Address`, the address with the
  fixed `toString` (Decision 2), and `canSendNonBounceable(sender: Sender): boolean` (Decision 3).
- `scripts/topUp.ts`: the question, the refusal, the confirmation line and the explorer link.
- `tests/NonBounceable.spec.ts` (new): the criteria below.
- `CHANGELOG.md`: one entry. The run-book pages `alerts/LibrarianFreezeSoon.md` and the "freezable"
  half of `alerts/LibrarianFrozen.md` get the script as the tested path, as a separate run-book change.
  The "frozen" half does not (corrected 2026-12-29: a frozen Librarian cannot be restored at all, because TON
  refuses to send a state that holds libraries): unfreezing needs a message that carries the account's exact state, which
  this script does not send.

## Invariants

No contract code, getter or stored data changes. The bounceable path of `topUp.ts` sends exactly
what it sent before (same destination form, value, body). The only difference is that it now refuses
a friendly address whose testnet flag does not match the network (Decision 4).

## Compatibility

None: no contract, message schema or stored layout changes. `nonBounceable` relies on Blueprint
0.45.0 calling `toString` on the destination for TON Connect and deeplink, and on the mnemonic
sender's class name. A Blueprint upgrade that changes either fails the test.

## Acceptance criteria

- [x] `nonBounceable(a).toString()` and `nonBounceable(a).toString({ urlSafe: true, testOnly: false })`
      return the non-bounceable form; `nonBounceable(a).equals(a)` is true
      (`tests/NonBounceable.spec.ts`).
- [x] Blueprint's own `tonDeepLink(nonBounceable(a), …)` produces a `ton://transfer/Uf…` link, and
      for an unmodified address the `Ef…` link, so the deeplink path is pinned against the installed
      Blueprint (`tests/NonBounceable.spec.ts`).
- [x] TON Connect's message: `TonConnectProvider.sendTransaction` with `nonBounceable(a)` passes the
      `Uf…` form to the connector's `sendTransaction` (a stub connector, `tests/NonBounceable.spec.ts`).
- [x] `canSendNonBounceable` is false for a sender backed by Blueprint's `MnemonicProvider`, true for
      `TonConnectProvider` and `DeeplinkProvider`, and false for a sender whose provider cannot be read
      (`tests/NonBounceable.spec.ts`).
- [x] `Y`, `yes`, ` y ` and `YES ` select non-bounceable; a raw address with yes is refused and nothing
      is sent; a raw address with no is still sent bounceable (`tests/NonBounceable.spec.ts`).
- [x] A friendly address whose testnet flag does not match the network is refused on both answers and
      nothing is sent; the first line names the network; on testnet the confirmation shows the `0f…`
      form and the link is testnet tonviewer (`tests/NonBounceable.spec.ts`).
- [x] The bounceable path of `topUp.ts` is unchanged: same `to`, `value` and body as before (read the
      diff; the question defaults to no).
- [x] `npm run check` passes (type-check, lint, all tests).
- [x] Manual, on testnet, by the owner before the first mainnet use: a non-bounceable top-up through
      TON Connect shows `bounce: false` on the incoming message in an explorer. Done on 2026-12-25 through
      `--deeplink` with Tonkeeper: transaction `0c431953…7ef4`, whose raw bytes show the wallet's message
      with `bounce: false`, and the receiving transaction on `0:250cc04a…fa72` with `credit_first: true`.
      Not yet tried through TON Connect.

## Out of scope

- Any contract change, including a non-bounceable path inside the treasury.
- The run-book pages' edit (a separate change in `HipoFinance/runbook` after this lands).
- Other scripts. The pull script (`sendMessageToLoan.ts`) goes through the treasury, whose own send is
  already non-bounceable.

## Open questions

None.
