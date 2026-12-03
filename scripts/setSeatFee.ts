import { Address, fromNano, toNano } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { Treasury } from '../wrappers/Treasury'
import { makePalette } from '../wrappers/colors'

// Sets the seat fee: a flat amount, in GRAM, that each borrower pays per staked loan, and the address it
// is sent to. See docs/specs/2026-12-01-seat-fee.md.
//
// Worth remembering while using it:
//
//   - The fee is snapshotted into each request when it is made, so this never reprices a loan already
//     requested; it applies from each borrower's next request. The recipient is read at settlement, so a
//     new recipient takes effect for every loan that settles after this lands.
//   - Borrowers must attach collateral that covers the fee as well. Raise it only after borrowers have been
//     told, and after fleet-borrower adds it to what it sends; until then their bids are refused.
//   - The treasury refuses a recipient that is not a basechain address or is the treasury itself, and a fee
//     above 1,000 GRAM.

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
    if (state.seatFee === undefined || state.seatFee < 0n) {
        ui.write(c.red('This treasury predates the seat fee (get_treasury_state has no index 31). Nothing was sent.'))
        return
    }

    console.info()
    console.info('  %s', c.bold('Seat fee'))
    console.info('  %s', c.grey('--------'))
    console.info('  %s %s GRAM per staked loan', c.grey('current fee:      '), fromNano(state.seatFee))
    console.info(
        '  %s %s',
        c.grey('current recipient:'),
        state.seatFeeRecipient == null ? c.grey('none') : state.seatFeeRecipient.toString(),
    )

    const answer = (await ui.input('What should be the seat fee, in GRAM? [0 turns it off, at most 1000]')).trim()
    if (!/^\d+(\.\d{1,9})?$/.test(answer)) {
        ui.write(c.red('Not a GRAM amount. Nothing was sent.'))
        return
    }
    const next = toNano(answer)
    if (next > toNano('1000')) {
        ui.write(c.red('Above 1,000 GRAM; the treasury would refuse it. Nothing was sent.'))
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
    if (next === state.seatFee && state.seatFeeRecipient != null && recipient.equals(state.seatFeeRecipient)) {
        ui.write(c.grey('Already set to those values. Nothing was sent.'))
        return
    }

    console.info()
    console.info('  %s %s GRAM per staked loan', c.grey('new fee:      '), c.yellowBold(fromNano(next)))
    console.info('  %s %s', c.grey('new recipient:'), c.cyan(recipient.toString()))
    if (state.seatFee === 0n && next > 0n) {
        console.info()
        console.info(
            '  %s',
            c.yellowBold(
                'This ENABLES the seat fee. Bids that do not state it (exit 112) or cover it are refused from now on.',
            ),
        )
        console.info('  %s', c.grey('Make sure borrowers were told and fleet-borrower adds the fee to its collateral.'))
    }

    // The treasury takes a change of the fee only in the fee-change window, while no normal bid can land
    // for the round open for bids (docs/specs/2026-12-02-explicit-seat-fee.md); outside it, the call
    // bounces with exit 113. A recipient-only change is taken at any time.
    if (next !== state.seatFee) {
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
    const confirm = await ui.input(`Type the new fee in GRAM again to confirm, or anything else to abort [${answer}]`)
    if (confirm.trim() !== answer) {
        ui.write(c.red('Aborted. Nothing was sent.'))
        return
    }

    await treasury.sendSetSeatFee(provider.sender(), {
        value: '0.1',
        seatFee: next,
        recipient,
    })

    ui.write(c.green('Sent. Check with showState that the seat fee reads ' + fromNano(next) + ' GRAM.'))
}
