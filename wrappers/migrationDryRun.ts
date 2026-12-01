import { Address, Cell, Dictionary, fromNano, toNano } from '@ton/core'
import { Blockchain, GetMethodError, SandboxContract, createShardAccount } from '@ton/sandbox'
import { Treasury } from './Treasury'
import { op } from './common'
import { Palette, makePalette } from './colors'

// Rehearses an upgrade against a real treasury account inside a local sandbox, so an operator can see
// what a migration actually does to live state before signing anything.
//
// This is deliberately generic rather than written around any one migration: it snapshots everything
// the treasury exposes, runs the upgrade, snapshots again, and reports every field that moved. A
// migration that changes something nobody intended shows up as a line in the diff rather than as a
// surprise on chain.

export interface Snapshot {
    codeHash: string
    dataHash: string
    dataBits: number
    dataRefs: number
    fields: [string, string][]
    /**
     * Getters that threw on this state for any reason but not existing in this code. On the migrated
     * side any entry fails the dry run: the root parsed (the upgrade itself succeeded) but something it
     * points to does not, as when a migrator rewrites the root and leaves the records in the old layout.
     */
    failures: string[]
}

export interface FieldChange {
    field: string
    before: string
    after: string
}

export interface DryRunResult {
    ok: boolean
    /** Why the upgrade would fail, when ok is false. */
    failure?: string
    exitCode?: number
    before: Snapshot
    after?: Snapshot
    changes: FieldChange[]
}

// An auction floor, or `absent` when the getter predates them (the wrapper reads those as -1).
function floor(value: bigint | undefined): string {
    return value == null || value < 0n ? 'absent (getter predates the field)' : String(value)
}

function dictSize(dict: Dictionary<bigint, unknown> | undefined): string {
    return dict == null ? 'absent' : `${String(dict.size)} entries`
}

function rate(totalCoins: bigint, totalTokens: bigint): string {
    if (totalTokens === 0n) return 'n/a'
    // Six decimal places, computed in integers so a rate change is never hidden by float rounding.
    const scaled = (totalCoins * 1_000_000n) / totalTokens
    return (Number(scaled) / 1_000_000).toFixed(6)
}

// Reads everything the treasury exposes. Ordered, so two snapshots line up positionally and a field
// appearing or disappearing between code versions is itself visible.
async function snapshot(treasury: SandboxContract<Treasury>, code: Cell, data: Cell): Promise<Snapshot> {
    const shell = {
        codeHash: code.hash().toString('hex'),
        dataHash: data.hash().toString('hex'),
        dataBits: data.bits.length,
        dataRefs: data.refs.length,
    }

    // A migration that changes the shape of get_treasury_state makes this wrapper unable to read the
    // side of the upgrade it was not built for -- and that is precisely the upgrade an operator most
    // wants to rehearse. Report what is still knowable from the raw cells rather than throwing, so
    // the run reaches its verdict; the field-by-field diff is what degrades, not the pass/fail.
    let s
    try {
        s = await treasury.getTreasuryState()
    } catch {
        return {
            ...shell,
            fields: [['state', 'not readable by this wrapper (get_treasury_state shape differs)']],
            failures: [],
        }
    }
    const failures: string[] = []

    const fields: [string, string][] = [
        ['total_coins', String(s.totalCoins)],
        ['total_tokens', String(s.totalTokens)],
        ['exchange rate', rate(s.totalCoins, s.totalTokens)],
        ['total_staking', String(s.totalStaking)],
        ['total_unstaking', String(s.totalUnstaking)],
        ['total_borrowers_stake', String(s.totalBorrowersStake)],
        ['total_request_fees', String(s.totalRequestFees)],
        ['deficit', String(s.deficit)],
        ['parent', s.parent?.toString() ?? 'null'],
        ['participations', dictSize(s.participations)],
        ['rounds_imbalance', String(s.roundsImbalance)],
        ['stopped', String(s.stopped)],
        ['instant_mint', String(s.instantMint)],
        ['loan_codes', dictSize(s.loanCodes)],
        ['previous_rate', String(s.previousRate)],
        ['current_rate', String(s.currentRate)],
        ['window_duration', String(s.windowDuration)],
        ['last_settled_round', String(s.lastSettledRound)],
        // Listed in STORAGE order, which is where these two live; the getter returns them last.
        ['mid_rate', String(s.midRate)],
        ['mid_round', String(s.midRound)],
        ['halter', s.halter.toString()],
        ['governor', s.governor.toString()],
        ['proposed_governor', s.proposedGovernor == null ? 'null' : s.proposedGovernor.hash().toString('hex')],
        ['governance_fee', String(s.governanceFee)],
        ['borrower_fee', String(s.borrowerFee)],
        ['reward_share', String(s.rewardShare)],
        ['min_efficiency', floor(s.minEfficiency)],
        ['min_request_stake', floor(s.minRequestStake)],
        ['stake_cap_floor', floor(s.stakeCapFloor)],
        // -1 / null from a treasury that predates the seat fee; 0 / none once upgraded, until set_seat_fee
        ['seat_fee', s.seatFee === undefined || s.seatFee < 0n ? 'absent' : String(s.seatFee)],
        [
            'seat_fee_recipient',
            s.seatFeeRecipient != null
                ? s.seatFeeRecipient.toString()
                : s.seatFee === undefined || s.seatFee < 0n
                  ? 'absent'
                  : 'none',
        ],
        ['collection_codes', dictSize(s.collectionCodes)],
        ['bill_codes', dictSize(s.billCodes)],
        ['old_parents', dictSize(s.oldParents)],
        ['pending_take', await pendingTake(treasury, failures)],
    ]

    // Each participation's pending take, the one field of a participation record this diff reads: a
    // migration that adds or rewrites it shows here per round, and any other field it touches still
    // moves the data hash above.
    for (const [round, participation] of [...s.participations].sort(([a], [b]) => (a < b ? -1 : 1))) {
        fields.push([
            `participation ${String(round)} pending_take`,
            participation.pendingTake == null
                ? 'absent (record predates the field)'
                : String(participation.pendingTake),
        ])
        // The code's own parse of the record: get_participation unpacks it to its end.
        try {
            await treasury.getParticipation(round)
        } catch (e) {
            failures.push(`get_participation(${String(round)}) ${describeFailure(e)}`)
        }
        // And each stored request through the code's own unpack_request: get_participation returns the
        // dicts raw, so a request layout the code cannot read would otherwise pass this rehearsal and
        // throw later in a non-bounceable handler. get_loan_request finds the borrower in whichever
        // dict holds it and unpacks the request to its end.
        const borrowers = new Set<bigint>()
        for (const dict of [participation.requests, participation.staked, participation.recovering]) {
            for (const key of dict?.keys() ?? []) borrowers.add(key)
        }
        for (const borrower of borrowers) {
            try {
                await treasury.getLoanRequest(round, Address.parseRaw('0:' + borrower.toString(16).padStart(64, '0')))
            } catch (e) {
                failures.push(`get_loan_request(${String(round)}, ${borrower.toString(16).slice(0, 8)}…) ${describeFailure(e)}`)
            }
        }
    }

    return { ...shell, fields, failures }
}

// The exit code a FunC get-method dispatcher throws for a method id it does not have.
const unknownMethod = 11

function describeFailure(e: unknown): string {
    return e instanceof GetMethodError ? `fails with exit code ${String(e.exitCode)}` : `fails: ${String(e)}`
}

// get_pending_take, or `absent` on a treasury whose code predates it. Any other failure is a failure,
// recorded as one and shown as one, never as absent.
async function pendingTake(treasury: SandboxContract<Treasury>, failures: string[]): Promise<string> {
    try {
        const p = await treasury.getPendingTake()
        return `${String(p.pendingTake)}${p.deciding ? ' (deciding)' : ''}`
    } catch (e) {
        if (e instanceof GetMethodError && e.exitCode === unknownMethod) {
            return 'absent (getter not in this code)'
        }
        const failure = `get_pending_take ${describeFailure(e)}`
        failures.push(failure)
        return 'FAILED: ' + failure
    }
}

async function accountCells(blockchain: Blockchain, address: Address): Promise<{ code: Cell; data: Cell }> {
    const contract = await blockchain.getContract(address)
    const state = contract.account.account?.storage.state
    if (state?.type !== 'active' || state.state.code == null || state.state.data == null) {
        throw new Error('treasury account is not active in the sandbox')
    }
    return { code: state.state.code, data: state.state.data }
}

// How far the treasury balance may move across the upgrade. A correct upgrade sends the inbound value
// back less its own fees (send::remaining_value), so the balance is unchanged but for fees; the
// sandbox account starts with nothing stored to pay for, so storage costs about nothing here.
const balanceTolerance = 10_000_000n // 0.01 GRAM

export async function dryRunUpgrade(opts: {
    address: Address
    currentCode: Cell
    currentData: Cell
    newCode: Cell
    migrateCode?: Cell
    governor: Address
    // Where the upgrade message asks for the gas excess; null is addr_none. The script passes what it
    // will send, so the dry run sends the same message.
    returnExcess: Address | null
}): Promise<DryRunResult> {
    const blockchain = await Blockchain.create()
    await blockchain.setShardAccount(
        opts.address,
        createShardAccount({
            workchain: opts.address.workChain,
            address: opts.address,
            code: opts.currentCode,
            data: opts.currentData,
            balance: toNano('100'),
        }),
    )
    const treasury = blockchain.openContract(Treasury.createFromAddress(opts.address))

    const before = await snapshot(treasury, opts.currentCode, opts.currentData)
    const balanceBefore = (await blockchain.getContract(opts.address)).balance

    const result = await treasury.sendUpgradeCode(blockchain.sender(opts.governor), {
        value: toNano('1'),
        newCode: opts.newCode,
        migrateCode: opts.migrateCode,
        returnExcess: opts.returnExcess,
    })

    // Only the treasury's own transaction is judged. The gas_excess refund is addressed to the real
    // governor, which does not exist as an account in this sandbox, so it lands uninitialized and
    // reports as aborted — an artifact of replaying mainnet state locally, not a real failure.
    const own = result.transactions.filter((t) => t.inMessage?.info.dest?.toString() === opts.address.toString())
    // Judge the upgrade's own transaction only: the one whose inbound message came from the governor.
    // Later treasury transactions, such as the bounce of an excess to the sandbox's missing governor,
    // are artifacts of the sandbox.
    const upgradeTx = own.find((t) => {
        const info = t.inMessage?.info
        return info?.type === 'internal' && info.src.equals(opts.governor)
    })
    if (upgradeTx === undefined) {
        return {
            ok: false,
            failure: 'no treasury transaction from the governor found in the dry run',
            before,
            changes: [],
        }
    }
    for (const tx of [upgradeTx]) {
        if (tx.description.type !== 'generic') continue
        const compute = tx.description.computePhase
        if (compute.type === 'skipped') {
            return { ok: false, failure: `compute phase skipped: ${compute.reason}`, before, changes: [] }
        }
        if (!compute.success) {
            return {
                ok: false,
                failure: `upgrade would FAIL with exit code ${String(compute.exitCode)}`,
                exitCode: compute.exitCode,
                before,
                changes: [],
            }
        }
        if (tx.description.actionPhase != null && !tx.description.actionPhase.success) {
            return {
                ok: false,
                failure: `action phase would fail with code ${String(tx.description.actionPhase.resultCode)}`,
                before,
                changes: [],
            }
        }
        // ignore_errors lets a send fail silently, as it did on 2026-11-28 with addr_none as the return
        // address: the upgrade succeeds and the excess stays in the treasury. So check the one message
        // the treasury created, not the governor's transaction.
        if (tx.description.actionPhase != null) {
            const skipped = tx.description.actionPhase.skippedActions
            const out = [...tx.outMessages.values()]
            const only = out.length === 1 ? out[0] : undefined
            const reaches =
                skipped === 0 &&
                only?.info.type === 'internal' &&
                only.info.dest.equals(opts.governor) &&
                only.body.beginParse().remainingBits >= 32 &&
                only.body.beginParse().preloadUint(32) === op.gasExcess
            if (!reaches) {
                const dests = out.map((m) => (m.info.type === 'internal' ? m.info.dest.toString() : m.info.type))
                return {
                    ok: false,
                    failure:
                        'upgrade would succeed but its gas excess would not reach the governor (skipped actions: ' +
                        `${String(skipped)}, out messages: ${String(out.length)}${dests.length > 0 ? ' to ' + dests.join(', ') : ''})`,
                    before,
                    changes: [],
                }
            }
            // The amount: a new upgrade_data that sent its whole balance, or a fixed large sum, reaches
            // the governor too. It may return at most what the upgrade message carried.
            const inbound = tx.inMessage?.info.type === 'internal' ? tx.inMessage.info.value.coins : 0n
            const sent = only.info.type === 'internal' ? only.info.value.coins : 0n
            if (sent > inbound) {
                return {
                    ok: false,
                    failure: `upgrade would send ${fromNano(sent)} GRAM to the governor, more than the ${fromNano(inbound)} GRAM it received`,
                    before,
                    changes: [],
                }
            }
        }
    }

    // The treasury must be neither poorer nor richer after the upgrade: poorer is a drain, richer is
    // an excess the treasury kept (sent too small, or not at all). A bounce of the excess from the
    // sandbox's missing governor comes back to the treasury and would hide a drain, so it is taken out.
    let bounced = 0n
    for (const t of own) {
        const info = t.inMessage?.info
        if (t !== upgradeTx && info?.type === 'internal' && info.bounced) bounced += info.value.coins
    }
    const balanceAfter = (await blockchain.getContract(opts.address)).balance - bounced
    if (balanceAfter < balanceBefore - balanceTolerance) {
        return {
            ok: false,
            failure: `treasury balance would fall by ${fromNano(balanceBefore - balanceAfter)} GRAM`,
            before,
            changes: [],
        }
    }
    if (balanceAfter > balanceBefore + balanceTolerance) {
        return {
            ok: false,
            failure: `treasury would keep ${fromNano(balanceAfter - balanceBefore)} GRAM of the upgrade's value instead of returning it`,
            before,
            changes: [],
        }
    }

    const cells = await accountCells(blockchain, opts.address)
    const after = await snapshot(treasury, cells.code, cells.data)

    // The upgrade went through, but the new code cannot read what it left behind.
    if (after.failures.length > 0) {
        return {
            ok: false,
            failure: 'the migrated state does not read under the new code: ' + after.failures.join('; '),
            before,
            after,
            changes: [],
        }
    }

    const changes: FieldChange[] = []
    for (let i = 0; i < before.fields.length; i++) {
        const [field, wasValue] = before.fields[i]
        const nowValue = after.fields[i]?.[1] ?? '(missing)'
        if (wasValue !== nowValue) changes.push({ field, before: wasValue, after: nowValue })
    }

    return { ok: true, before, after, changes }
}

// Renders the result for a terminal. Kept here so the script stays about the upgrade flow and this
// stays testable on its own. The palette is a parameter rather than read from the environment, so a
// test can pin colour on or off instead of depending on how the runner attaches stdout.
export function formatDryRun(result: DryRunResult, palette: Palette = makePalette()): string {
    const c = palette
    const rule = c.grey('================================================================================')
    const lines: string[] = []
    lines.push(rule)
    lines.push(c.bold('DRY RUN — this upgrade replayed against the live account in a local sandbox'))
    lines.push(rule)

    if (!result.ok) {
        lines.push('')
        lines.push('  ' + c.redBold('RESULT: ' + (result.failure ?? 'unknown failure')))
        lines.push('')
        lines.push(c.red('  Nothing would change on chain: the treasury would stay on its current code'))
        lines.push(c.red('  with its current data. Do not send this upgrade.'))
        lines.push(rule)
        return lines.join('\n')
    }

    const after = result.after
    if (after == null) return lines.join('\n')

    const move = (was: string, now: string) => `${c.red(was)} ${c.grey('->')} ${c.green(now)}`

    lines.push('')
    lines.push(`  code hash   ${move(result.before.codeHash.slice(0, 16), after.codeHash.slice(0, 16))}`)
    lines.push(`  data hash   ${move(result.before.dataHash.slice(0, 16), after.dataHash.slice(0, 16))}`)
    lines.push(
        '  data size   ' +
            move(
                `${String(result.before.dataBits)} bits / ${String(result.before.dataRefs)} refs`,
                `${String(after.dataBits)} bits / ${String(after.dataRefs)} refs`,
            ),
    )
    lines.push('')

    // An empty change list means two very different things, and an operator must not have to guess
    // which. Say so explicitly when the state could not be itemised at all.
    const unreadable = (s: Snapshot) => s.fields.length === 1 && s.fields[0][0] === 'state'
    if (unreadable(result.before) || unreadable(after)) {
        lines.push('  ' + c.yellowBold('STATE DIFF: not readable across this upgrade.'))
        lines.push(
            '  ' +
                c.yellow(
                    'get_treasury_state changes shape here, so fields cannot be compared. The hashes above' +
                        ' still hold. Verify this one by reading the migrator.',
                ),
        )
    } else if (result.changes.length === 0) {
        lines.push('  ' + c.green('STATE DIFF: no field changed. This upgrade replaces code only.'))
    } else {
        lines.push('  ' + c.yellowBold(`STATE DIFF: ${String(result.changes.length)} field(s) would change.`))
        lines.push('  ' + c.yellow('Read every line. Anything here that you did not intend is a reason to stop.'))
        lines.push('')
        const width = Math.max(...result.changes.map((ch) => ch.field.length))
        for (const change of result.changes) {
            lines.push(`    ${c.cyan(change.field.padEnd(width))}  ${c.red('- ' + change.before)}`)
            lines.push(`    ${' '.repeat(width)}  ${c.green('+ ' + change.after)}`)
        }
    }

    lines.push('')
    lines.push(c.grey('  Fields NOT covered by this diff: the contents of participations, loan_codes,'))
    lines.push(c.grey('  collection_codes, bill_codes and old_parents. Only their entry counts are compared,'))
    lines.push(c.grey('  because the migration moves them as opaque refs.'))
    lines.push(rule)
    return lines.join('\n')
}
