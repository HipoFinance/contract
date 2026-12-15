import { Address } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { Treasury } from '../wrappers/Treasury'
import { makePalette } from '../wrappers/colors'

// Sets the auction floors that request_loan_v2 enforces: the pool floor rate (0 for off) and the minimum
// loan. The third value of the message, once stake_cap_floor, is retired: this script always sends 0 for
// it, and the treasury refuses anything else. It is not asked for.
//
//   - pool floor rate: what every loan owes the pool at least, per GRAM lent, the same for every loan. A
//     loan the elector returns unelected still pays the pool this much, so it is what makes holding capacity
//     that earns nothing cost the holder. It is shown and typed here in GRAM per million GRAM lent (586 is
//     0.0586%); the treasury stores nanoGRAM per GRAM lent, which is 1,000 times that number. Keep it a
//     little under the pool's contractual share at current yield. It changes only in the fee-change window
//     (exit 113 outside), like the minimum seat rate. Do not type a min_efficiency here: 600 would be read
//     as 600 GRAM per million, and the prompt asks for the number back to catch it.
//   - minimum loan (min_request_stake in the getter and the message): the least loan_amount a bid may ask
//     for, in WHOLE GRAM. The stake ceiling, the most a borrower may stake (loan + collateral), follows
//     from it: min(minimum loan x config 17 max_stake_factor / 65536, config 17 max_stake), which is 4.5
//     times the minimum on mainnet. Keep the minimum at, or a little above, the lowest stake a newcomer
//     could be elected with (the electable line). Policy: when the line comes within 10,000 GRAM of the
//     minimum, raise it to the line plus 25,000, never above the smallest elected stake, early in the auction
//     and not in the last 30 minutes before the close. The halter does that with scripts/setMinLoan.ts; the
//     governor lowers it when the line falls. It must be above 0, and the ceiling must be at least config 17's
//     min_stake plus 1 GRAM; the contract refuses anything else. Before the loan size limits release
//     this was the least loan + collateral; the value stored then is the same number now read as the
//     minimum loan.
//   - the retired value: always 0.
//
// A raise of the minimum lands only while bids are open: from the close until the next round starts the
// treasury refuses it with exit 113, which is the fee-change window. The pool floor rate changes only INSIDE
// that window. So an order that does both can never land, and this script refuses to build one: send the rate
// change in the window and the raise while bids are open, as two orders. A lowering lands at any time.
//
// A halter may raise the minimum while this order waits for signatures, and the order sets the minimum it
// carries when it lands, which can undo that raise. Read index 29 of get_treasury_state again (showState)
// before the last signature, and drop the order if it moved.
//
// The pool floor rate is snapshotted into each request as an amount when it arrives, and the minimum loan
// and the ceiling are checked then, so a change applies to the requests sent after it. A request already standing is
// decided as usual, even above a lowered ceiling. Revisit the minimum when the election's limits move.
//
// See docs/specs/2026-12-12-loan-size-limits.md, docs/specs/2026-09-28-auction-floors-and-forced-accrual.md
// and docs/specs/2026-12-09-seat-fee-auction.md.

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
    if ((state.poolFloorRate ?? -1n) < 0n) {
        ui.write(c.red('This treasury predates the seat fee auction: upgrade it first. Nothing was sent.'))
        return
    }
    const current = {
        poolFloorRate: state.poolFloorRate ?? 0n,
        minRequestStake: state.minRequestStake ?? 0n,
    }

    console.info()
    console.info('  %s', c.bold('Auction floors'))
    console.info('  %s', c.grey('--------------'))
    show(c, 'current', current)

    const readRate = async (question: string, fallback: bigint): Promise<bigint | null> => {
        const answer = (await ui.input(question)).trim()
        if (answer === '') {
            return fallback
        }
        if (!/^\d+(\.\d{1,3})?$/.test(answer)) {
            ui.write(c.red('Not a GRAM per million rate. Nothing was sent.'))
            return null
        }
        // thousandths of a GRAM per million are exactly nanoGRAM per GRAM lent
        const [whole, fraction = ''] = answer.split('.')
        const rate = BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, '0'))
        if (rate >= 1n << 24n) {
            ui.write(c.red('Above the most the treasury stores (16,777.215 GRAM per million). Nothing was sent.'))
            return null
        }
        // Typed back, so a value meant in the old units (600 for min_efficiency) is caught before signing.
        const again = (
            await ui.input(`Type ${perMillion(rate)} GRAM per million again to confirm, or anything else to abort`)
        ).trim()
        if (again !== perMillion(rate) && again !== answer) {
            ui.write(c.red('Aborted. Nothing was sent.'))
            return null
        }
        return rate
    }
    const read = async (question: string, fallback: bigint, max: bigint): Promise<bigint | null> => {
        const answer = (await ui.input(`${question} (default: ${String(fallback)})`)).trim()
        if (answer === '') {
            return fallback
        }
        if (!/^\d+$/.test(answer) || BigInt(answer) > max) {
            ui.write(c.red(`Not a whole number in [0, ${String(max)}]. Nothing was sent.`))
            return null
        }
        return BigInt(answer)
    }
    const poolFloorRate = await readRate(
        `Pool floor rate, GRAM per million lent, up to 3 decimals (default: ${perMillion(current.poolFloorRate)})`,
        current.poolFloorRate,
    )
    if (poolFloorRate == null) return
    const minRequestStake = await read('Minimum loan, whole GRAM', current.minRequestStake, (1n << 32n) - 1n)
    if (minRequestStake == null) return
    if (minRequestStake === 0n) {
        ui.write(c.red('The minimum loan must be above 0; the contract refuses 0. Nothing was sent.'))
        return
    }

    // The third value is retired and must be 0.
    const next = { poolFloorRate, minRequestStake, stakeCapFloor: 0n }
    if (next.poolFloorRate === current.poolFloorRate && next.minRequestStake === current.minRequestStake) {
        ui.write(c.grey('Already set to those values. Nothing was sent.'))
        return
    }

    if (next.poolFloorRate !== current.poolFloorRate && next.minRequestStake > current.minRequestStake) {
        ui.write(
            c.red(
                'This order changes the pool floor rate (only inside the fee-change window) and raises the minimum ' +
                    'loan (only outside it), so it could never land. Send them as two orders. Nothing was sent.',
            ),
        )
        return
    }

    console.info()
    show(c, 'new', next)
    console.info()
    if (next.minRequestStake > current.minRequestStake) {
        console.info(
            '  %s',
            c.yellowBold('This RAISES the minimum loan: it lands only while bids are open (exit 113 from the close).'),
        )
    }
    console.info('  %s', c.grey('Read index 29 again before the last signature of a multisig order.'))
    console.info()
    const confirm = await ui.input('Type "yes" to send')
    if (confirm.trim() !== 'yes') {
        ui.write(c.red('Aborted. Nothing was sent.'))
        return
    }

    await treasury.sendSetAuctionFloorsV2(provider.sender(), { value: '0.1', ...next })
    ui.write(c.green('Sent. Check with showState that the pool floor rate and the minimum loan read as above.'))
}

function show(c: ReturnType<typeof makePalette>, label: string, v: { poolFloorRate: bigint; minRequestStake: bigint }) {
    const floor = (x: bigint, unit: string) => (x > 0n ? c.yellow(x.toLocaleString() + unit) : c.grey('off'))
    console.info(
        '  %s pool_floor_rate %s   minimum loan (min_request_stake) %s   retired value 0 (always sent)',
        c.grey(label + ':'),
        v.poolFloorRate > 0n ? c.yellow(perMillion(v.poolFloorRate) + ' GRAM per million lent') : c.grey('off'),
        floor(v.minRequestStake, ' GRAM'),
    )
}

// A rate in nanoGRAM per GRAM lent as GRAM per million lent, which is the same number over 1,000.
function perMillion(rate: bigint): string {
    return `${(rate / 1000n).toString()}.${(rate % 1000n).toString().padStart(3, '0')}`
}
