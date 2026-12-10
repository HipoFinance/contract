import { Address } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { Treasury } from '../wrappers/Treasury'
import { makePalette } from '../wrappers/colors'

// Sets the minimum seat rate and the address every seat fee is sent to. See
// docs/specs/2026-12-09-seat-fee-auction.md.
//
// Worth remembering while using it:
//
//   - Borrowers bid a seat fee for their loan, and bids rank by seat fee per GRAM lent. A normal bid below
//     the minimum rate is refused with exit 114. The rate is shown and typed here in GRAM per million GRAM
//     lent (50 is 0.005%); the treasury stores nanoGRAM per GRAM lent, which is 1,000 times that number.
//   - A bid's seat fee is stored in its request, so this never reprices a loan already requested. A shrink
//     after the soft close is not checked against the minimum. The recipient is read at settlement, so a
//     new recipient takes effect for every loan that settles after this lands.
//   - The treasury refuses a recipient that is not a basechain address or is the treasury itself, and a
//     rate above 1,000 GRAM per million.

// The most set_seat_rate accepts: fee::max_seat_rate, nanoGRAM per GRAM lent.
const maxSeatRate = 1_000_000n

// A rate in nanoGRAM per GRAM lent as GRAM per million lent, which is the same number over 1,000.
function perMillion(rate: bigint): string {
    return `${(rate / 1000n).toString()}.${(rate % 1000n).toString().padStart(3, '0')}`
}

export async function run(provider: NetworkProvider) {
    const ui = provider.ui()
    const c = makePalette()

    const defaultTreasuryAddress =
        provider.network() === 'mainnet' ? 'EQCLyZHP4Xe8fpchQz76O-_RmUhaVc_9BAoGyJrwJrcbz2eZ' : ''
    const prompt = defaultTreasuryAddress
        ? `Enter the friendly address of the treasury (default: ${defaultTreasuryAddress})`
        : 'Enter the friendly address of the treasury'
    const addressString = (await ui.input(prompt)) || defaultTreasuryAddress
    const treasuryAddress = Address.parse(addressString)
    const treasury = provider.open(Treasury.createFromAddress(treasuryAddress))

    const state = await treasury.getTreasuryState()
    if (state.minSeatRate === undefined || state.minSeatRate < 0n) {
        ui.write(
            c.red(
                'This treasury predates the seat fee auction (get_treasury_state has no index 33). Nothing was sent.',
            ),
        )
        return
    }
    const currentRate = state.minSeatRate

    console.info()
    console.info('  %s', c.bold('Minimum seat rate'))
    console.info('  %s', c.grey('-----------------'))
    console.info('  %s %s GRAM per million lent', c.grey('current rate:     '), perMillion(currentRate))
    console.info(
        '  %s %s',
        c.grey('current recipient:'),
        state.seatFeeRecipient == null ? c.grey('none') : state.seatFeeRecipient.toString(),
    )

    const answer = (
        await ui.input(
            'What should be the minimum seat rate, in GRAM per million GRAM lent? [0 turns it off, at most 1000, up to 3 decimals]',
        )
    ).trim()
    if (!/^\d+(\.\d{1,3})?$/.test(answer)) {
        ui.write(c.red('Not a GRAM per million rate. Nothing was sent.'))
        return
    }
    // thousandths of a GRAM per million are exactly nanoGRAM per GRAM lent
    const [whole, fraction = ''] = answer.split('.')
    const next = BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, '0'))
    if (next > maxSeatRate) {
        ui.write(c.red('Above 1,000 GRAM per million; the treasury would refuse it. Nothing was sent.'))
        return
    }

    const recipientDefault = state.seatFeeRecipient?.toString() ?? ''
    const recipientAnswer =
        (await ui.input(
            recipientDefault
                ? `Recipient address (default: keep ${recipientDefault})`
                : 'Recipient address (a basechain wallet Hipo controls)',
        )) || recipientDefault
    let recipient: Address
    try {
        recipient = Address.parse(recipientAnswer.trim())
    } catch {
        ui.write(c.red('Not an address. Nothing was sent.'))
        return
    }
    if (recipient.workChain !== 0) {
        ui.write(c.red('The recipient must be on the basechain (workchain 0). Nothing was sent.'))
        return
    }
    if (recipient.equals(treasuryAddress)) {
        ui.write(c.red('The recipient cannot be the treasury itself. Nothing was sent.'))
        return
    }
    if (next === currentRate && state.seatFeeRecipient != null && recipient.equals(state.seatFeeRecipient)) {
        ui.write(c.grey('Already set to those values. Nothing was sent.'))
        return
    }

    console.info()
    console.info('  %s %s GRAM per million lent', c.grey('new rate:     '), c.yellowBold(perMillion(next)))
    console.info('  %s %s', c.grey('new recipient:'), c.cyan(recipient.toString()))
    if (next > currentRate) {
        console.info()
        console.info(
            '  %s',
            c.yellowBold('This RAISES the minimum. Bids that offer less than it per GRAM lent are refused (exit 114).'),
        )
        console.info('  %s', c.grey('Make sure borrowers were told and their software bids at least the new rate.'))
    }

    // The treasury takes a change of the fee only in the fee-change window, while no normal bid can land
    // for the round open for bids (docs/specs/2026-12-02-explicit-seat-fee.md); outside it, the call
    // bounces with exit 113. A recipient-only change is taken at any time.
    if (next !== currentRate) {
        const times = await treasury.getTimes()
        const auction = await treasury.getAuctionClose(times.nextRoundSince)
        // status 2: past open; 1: open, window from its close; 0: no bids yet, window from participate_since
        const opensAt = auction.status === 2n ? 0n : auction.status === 1n ? auction.close : times.participateSince
        const now = BigInt(Math.floor(Date.now() / 1000))
        const at = (t: bigint) => new Date(Number(t) * 1000).toISOString().replace('.000Z', ' UTC')
        console.info()
        if (now < opensAt) {
            ui.write(
                c.red(
                    `Outside the fee-change window: bids are open for round ${times.nextRoundSince.toString()}. The window opens at ` +
                        `${at(opensAt)} and lasts until the round starts at ${at(times.nextRoundSince)}. Nothing was sent.`,
                ),
            )
            return
        }
        console.info(
            '  %s',
            c.grey(
                `Fee-change window open until ${at(times.nextRoundSince)}. A multisig transaction must execute ` +
                    'before then, or the treasury refuses it (exit 113) and it has to be sent again.',
            ),
        )
    }

    console.info()
    // Typing the rate back catches a value meant in another unit, such as 600 for the old min_efficiency.
    const confirm = await ui.input(
        `Type the new rate in GRAM per million lent again to confirm, or anything else to abort [${answer}]`,
    )
    if (confirm.trim() !== answer) {
        ui.write(c.red('Aborted. Nothing was sent.'))
        return
    }

    await treasury.sendSetSeatRate(provider.sender(), {
        value: '0.1',
        minSeatRate: next,
        recipient,
    })

    ui.write(
        c.green(
            'Sent. Check with showState that the minimum seat rate reads ' + perMillion(next) + ' GRAM per million.',
        ),
    )
}
