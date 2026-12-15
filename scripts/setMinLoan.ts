import { Address } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { Treasury } from '../wrappers/Treasury'
import { makePalette } from '../wrappers/colors'

// Sets the minimum loan alone (set_min_loan): the least loan_amount a bid may ask for, in WHOLE GRAM. It is
// stored in the same place as the third getter value min_request_stake (get_treasury_state index 29), and it
// moves the stake ceiling, the most a borrower may stake (loan + collateral):
//
//   stake ceiling = min(minimum loan x config 17 max_stake_factor / 65536, config 17 max_stake)
//
// which is 4.5 times the minimum on mainnet. This script sends from the connected wallet, whichever it is.
//
//   - The governor may set any value above 0 whose ceiling is at least config 17's min_stake plus 1 GRAM.
//   - The halter may only RAISE it: a value not strictly above the stored one is refused with exit 103, and this
//     script refuses it before sending. The message carries no pool floor rate, so the halter cannot touch it.
//   - A raise lands only while bids are open. From the close of the next round's auction until that round
//     starts (the fee-change window), the treasury refuses a raise with exit 113, from the halter and the
//     governor alike. A lowering by the governor lands at any time.
//
// Policy for the halter's raise:
//
//   - Raise it when the electable line (the lowest stake a newcomer could be elected with, from an elector
//     simulation) comes within 10,000 GRAM of the minimum. Raise it to the line plus 25,000 GRAM.
//   - Never above the smallest elected stake.
//   - Early in the auction, and not in the last 30 minutes before the close. A bid in flight below the new
//     minimum is refused with exit 102, and a borrower needs time to send again. The contract does not
//     enforce the 30 minutes.
//   - The governor lowers it when the line falls, inside the window where it can.
//
// A raise refuses bids and revisions below the new minimum. A request already standing stays and is lent whole
// at decide if it fits. A governor order of set_auction_floors_v2 prepared earlier carries its own minimum and
// can undo a raise when it lands, so read index 29 again before signing it.
//
// See docs/specs/2026-12-14-close-ends-revisions-and-halter-min-loan.md and
// docs/specs/2026-12-12-loan-size-limits.md.

const mainnetStakeFactor = '4.5'

export async function run(provider: NetworkProvider) {
    const ui = provider.ui()
    const c = makePalette()

    const defaultTreasuryAddress =
        provider.network() === 'mainnet' ? 'EQCLyZHP4Xe8fpchQz76O-_RmUhaVc_9BAoGyJrwJrcbz2eZ' : ''
    const prompt = defaultTreasuryAddress
        ? `Enter the friendly address of the treasury (default: ${defaultTreasuryAddress})`
        : 'Enter the friendly address of the treasury'
    const treasuryAddress = Address.parse((await ui.input(prompt)) || defaultTreasuryAddress)
    const treasury = provider.open(Treasury.createFromAddress(treasuryAddress))

    const state = await treasury.getTreasuryState()
    if ((state.minRequestStake ?? -1n) < 0n) {
        ui.write(c.red('This treasury predates the loan size limits: upgrade it first. Nothing was sent.'))
        return
    }
    const current = state.minRequestStake ?? 0n

    // The ceiling needs config 17, which the treasury does not return. Type it from the chain (the factor is
    // max_stake_factor / 65536, 4.5 on mainnet; max_stake in whole GRAM, empty for no cap).
    const factorAnswer = (
        await ui.input(`Config 17 max_stake_factor as a multiple, 3 decimals at most (default: ${mainnetStakeFactor})`)
    ).trim()
    const factorText = factorAnswer === '' ? mainnetStakeFactor : factorAnswer
    if (!/^\d+(\.\d{1,3})?$/.test(factorText)) {
        ui.write(c.red('Not a multiple such as 4.5. Nothing was sent.'))
        return
    }
    const [factorWhole, factorFraction = ''] = factorText.split('.')
    const factorThousandths = BigInt(factorWhole) * 1000n + BigInt(factorFraction.padEnd(3, '0'))
    const maxStakeAnswer = (await ui.input('Config 17 max_stake in whole GRAM (default: no cap)')).trim()
    if (maxStakeAnswer !== '' && !/^\d+$/.test(maxStakeAnswer)) {
        ui.write(c.red('Not a whole number. Nothing was sent.'))
        return
    }
    const ceiling = (minLoan: bigint) => {
        const byFactor = (minLoan * factorThousandths) / 1000n
        return maxStakeAnswer !== '' && BigInt(maxStakeAnswer) < byFactor ? BigInt(maxStakeAnswer) : byFactor
    }

    console.info()
    console.info('  %s', c.bold('Minimum loan'))
    console.info('  %s', c.grey('------------'))
    show(c, 'current', current, ceiling(current))

    const answer = (await ui.input(`New minimum loan, whole GRAM (stored now: ${current.toString()})`)).trim()
    if (!/^\d+$/.test(answer) || BigInt(answer) >= 1n << 32n) {
        ui.write(c.red('Not a whole number in [1, 4294967295]. Nothing was sent.'))
        return
    }
    const next = BigInt(answer)
    if (next === 0n) {
        ui.write(c.red('The minimum loan must be above 0; the contract refuses 0. Nothing was sent.'))
        return
    }
    if (next === current) {
        ui.write(c.grey('Already set to that value. Nothing was sent.'))
        return
    }

    console.info()
    show(c, 'new', next, ceiling(next))
    console.info()

    if (next < current) {
        console.info(
            '  %s',
            c.yellowBold('This LOWERS the minimum. Only the governor may; the treasury refuses the halter (103).'),
        )
        const sure = await ui.input('Sending as the governor? Type "governor" to go on, or anything else to abort')
        if (sure.trim() !== 'governor') {
            ui.write(c.red('Aborted. Nothing was sent.'))
            return
        }
    } else {
        // The halter may only raise, and a raise lands only outside the fee-change window.
        console.info(
            '  %s',
            c.yellowBold('This RAISES the minimum. Bids and revisions below it are refused (exit 102) from now on.'),
        )
        const times = await treasury.getTimes()
        const auction = await treasury.getAuctionClose(times.nextRoundSince)
        // status 2: past open, window already; 1: open, window from its close; 0: no bids yet, from participate_since
        const opensAt = auction.status === 2n ? 0n : auction.status === 1n ? auction.close : times.participateSince
        const now = BigInt(Math.floor(Date.now() / 1000))
        const at = (t: bigint) => new Date(Number(t) * 1000).toISOString().replace('.000Z', ' UTC')
        if (now >= opensAt) {
            ui.write(
                c.red(
                    `A raise is refused with exit 113 now: the fee-change window is open until the round starts at ` +
                        `${at(times.nextRoundSince)}. Send it after that, while bids are open. Nothing was sent.`,
                ),
            )
            return
        }
        const left = Number(opensAt - now)
        console.info(
            '  %s',
            c.grey(`Bids are open until ${at(opensAt)} (in ${(left / 3600).toFixed(1)} h). The close may move later.`),
        )
        if (left < 1800) {
            console.info(
                '  %s',
                c.yellowBold('The close is under 30 minutes away. Policy: no raise in the last 30 minutes.'),
            )
        } else if (left < 2 * 3600) {
            console.info('  %s', c.yellowBold('The close is near. Policy: raise early in the auction.'))
        }
        console.info(
            '  %s',
            c.grey('A raise that lands after the close, or a multisig order that waits past it, is refused with 113.'),
        )
    }

    console.info()
    const confirm = await ui.input('Type "yes" to send')
    if (confirm.trim() !== 'yes') {
        ui.write(c.red('Aborted. Nothing was sent.'))
        return
    }

    await treasury.sendSetMinLoan(provider.sender(), { value: '0.1', minLoan: next })
    ui.write(c.green('Sent. Check with showState that the minimum loan (index 29) reads ' + next.toString() + '.'))
}

function show(c: ReturnType<typeof makePalette>, label: string, minLoan: bigint, ceiling: bigint) {
    console.info(
        '  %s minimum loan %s GRAM   stake ceiling %s GRAM',
        c.grey(label + ':'),
        c.yellow(minLoan.toLocaleString()),
        c.yellow(ceiling.toLocaleString()),
    )
}
