import { Address } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { Treasury } from '../wrappers/Treasury'
import { makePalette } from '../wrappers/colors'

// Sets the two loan size limits together (set_loan_limits), governor only (build it as a multisig order); the
// halter is refused. It replaces set_auction_floors_v2, which the treasury refuses, because the pool floor now
// follows the measured rates and has no setting. Both limits are in WHOLE GRAM:
//
//   - minimum loan (get_treasury_state index 29): the least loan_amount a bid may ask for, above 0;
//   - maximum stake (index 30): the most a borrower may stake, loan + top-up + collateral, 0 for none. Not 0,
//     it must be at least 1.1 times the minimum loan.
//
//   stake ceiling = min(minimum loan x config 17 max_stake_factor / 65536, config 17 max_stake, maximum stake)
//
// The factor is 4.5 on mainnet. The ceiling must be at least config 17's min_stake plus 1 GRAM. The contract
// refuses anything else with exit 109, and this script checks the first two before sending. It sends from the
// connected wallet, whichever it is; anyone but the governor is refused with exit 103.
//
// Timing: a change of either limit lands only while bids are open. From the close of the next round's auction
// until that round starts (the fee-change window), the treasury refuses it with exit 113.
//
// Weekly review (Behrang, 2026-12-19): keep the range at the electable line. The first range is 700,000 to
// 3,000,000. A loan is fully elected while the smallest elected validator has at least the maximum stake divided
// by 4.5. Raise the minimum only before the round's first bid: a bid placed after a lowering and before a raise
// stays and is lent whole below the new minimum.
//
// A request already standing stays: below a raised minimum it is lent whole if it fits, above a lowered ceiling
// it is lent at its own size with no top-up. An order prepared earlier carries its own limits and sets them when it
// lands, so read indices 29 and 30 again before signing it.
//
// See docs/specs/2026-12-16-recovery-retry-and-governance-guards.md, Decision 12, and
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
    const current = { minLoan: state.minRequestStake ?? 0n, maxStakeLimit: state.maxStakeLimit ?? 0n }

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
    const ceiling = (v: { minLoan: bigint; maxStakeLimit: bigint }) => {
        let result = (v.minLoan * factorThousandths) / 1000n
        if (maxStakeAnswer !== '' && BigInt(maxStakeAnswer) < result) result = BigInt(maxStakeAnswer)
        if (v.maxStakeLimit !== 0n && v.maxStakeLimit < result) result = v.maxStakeLimit
        return result
    }

    console.info()
    console.info('  %s', c.bold('Loan size limits'))
    console.info('  %s', c.grey('----------------'))
    show(c, 'stored', current, ceiling(current))

    const read = async (question: string, fallback: bigint): Promise<bigint | null> => {
        const answer = (await ui.input(`${question} (stored now: ${fallback.toString()})`)).trim()
        if (answer === '') {
            return fallback
        }
        if (!/^\d+$/.test(answer) || BigInt(answer) >= 1n << 32n) {
            ui.write(c.red('Not a whole number in [0, 4294967295]. Nothing was sent.'))
            return null
        }
        return BigInt(answer)
    }
    const minLoan = await read('New minimum loan, whole GRAM', current.minLoan)
    if (minLoan == null) return
    if (minLoan === 0n) {
        ui.write(c.red('The minimum loan must be above 0; the contract refuses 0. Nothing was sent.'))
        return
    }
    const maxStakeLimit = await read(
        'New maximum stake (loan + top-up + collateral), whole GRAM, 0 for none',
        current.maxStakeLimit,
    )
    if (maxStakeLimit == null) return
    if (maxStakeLimit !== 0n && maxStakeLimit * 10n < minLoan * 11n) {
        ui.write(
            c.red(
                'The maximum stake must be 0 or at least 1.1 times the minimum loan; the contract refuses it. ' +
                    'Nothing was sent.',
            ),
        )
        return
    }
    const next = { minLoan, maxStakeLimit }
    if (next.minLoan === current.minLoan && next.maxStakeLimit === current.maxStakeLimit) {
        ui.write(c.grey('Already set to those values. Nothing was sent.'))
        return
    }

    console.info()
    show(c, 'stored', current, ceiling(current))
    show(c, 'new', next, ceiling(next))
    console.info()
    if (next.maxStakeLimit === 0n && current.maxStakeLimit !== 0n) {
        console.info(
            '  %s',
            c.yellowBold('This REMOVES the maximum stake: the ceiling goes back to the factor times the minimum.'),
        )
    }

    const times = await treasury.getTimes()
    const auction = await treasury.getAuctionClose(times.nextRoundSince)
    // status 2: past open, window already; 1: open, window from its close; 0: no bids yet, from participate_since
    const opensAt = auction.status === 2n ? 0n : auction.status === 1n ? auction.close : times.participateSince
    const now = BigInt(Math.floor(Date.now() / 1000))
    const at = (t: bigint) => new Date(Number(t) * 1000).toISOString().replace('.000Z', ' UTC')
    if (now >= opensAt) {
        ui.write(
            c.red(
                `A change is refused with exit 113 now: the fee-change window is open until the round starts at ` +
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
    if (left < 2 * 3600) {
        console.info(
            '  %s',
            c.yellowBold('The close is near. A multisig order that waits past it is refused with 113.'),
        )
    }
    if (next.minLoan > current.minLoan && auction.status === 1n) {
        console.info(
            '  %s',
            c.yellowBold('This RAISES the minimum after the first bid: a small bid placed since a lowering stays.'),
        )
    }

    console.info()
    const confirm = await ui.input('Type "yes" to send')
    if (confirm.trim() !== 'yes') {
        ui.write(c.red('Aborted. Nothing was sent.'))
        return
    }

    await treasury.sendSetLoanLimits(provider.sender(), { value: '0.1', ...next })
    ui.write(c.green('Sent. Check with showState that indices 29 and 30 read as above.'))
}

function show(
    c: ReturnType<typeof makePalette>,
    label: string,
    v: { minLoan: bigint; maxStakeLimit: bigint },
    ceiling: bigint,
) {
    console.info(
        '  %s minimum loan %s GRAM   maximum stake %s   stake ceiling %s GRAM',
        c.grey(label + ':'),
        c.yellow(v.minLoan.toLocaleString()),
        v.maxStakeLimit > 0n ? c.yellow(v.maxStakeLimit.toLocaleString() + ' GRAM') : c.grey('none'),
        c.yellow(ceiling.toLocaleString()),
    )
}
