import { Address } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { Treasury } from '../wrappers/Treasury'
import { makePalette } from '../wrappers/colors'

// Sets the three auction floors that request_loan_v2 enforces. Each is 0 for off.
//
//   - pool floor rate: what every loan owes the pool at least, per GRAM lent, the same for every loan. A
//     loan the elector returns unelected still pays the pool this much, so it is what makes holding capacity
//     that earns nothing cost the holder. It is shown and typed here in GRAM per million GRAM lent (586 is
//     0.0586%); the treasury stores nanoGRAM per GRAM lent, which is 1,000 times that number. Keep it a
//     little under the pool's contractual share at current yield. It changes only in the fee-change window
//     (exit 113 outside), like the minimum seat rate. Do not type a min_efficiency here: 600 would be read
//     as 600 GRAM per million, and the prompt asks for the number back to catch it.
//   - min_request_stake: the least loan + collateral a request may carry, in WHOLE GRAM. Keep it a
//     little under the smallest stake the elector elects, so a request that could never be elected is
//     refused and one that could is not.
//   - stake_cap_floor: the lowest max_stake honoured, in WHOLE GRAM; a lower non-zero cap is raised to
//     it. Keep it a little under the elector's per-validator limit (max_factor times the smallest
//     elected stake), so a cap still stops stake that would earn nothing but cannot leave the leftover
//     unlent. It must be 0 or at least min_request_stake; the contract refuses anything else.
//
// The pool floor rate is snapshotted into each request as an amount when it arrives, and the stake floors
// are checked then, so a change applies to the requests sent after it. The cap floor is written into the
// request then too. Revisit the values when the election's floor or limit moves.
//
// See docs/specs/2026-09-28-auction-floors-and-forced-accrual.md and
// docs/specs/2026-12-09-seat-fee-auction.md.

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
        stakeCapFloor: state.stakeCapFloor ?? 0n,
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
    const minRequestStake = await read(
        'Minimum loan + collateral, whole GRAM',
        current.minRequestStake,
        (1n << 32n) - 1n,
    )
    if (minRequestStake == null) return
    const stakeCapFloor = await read('Stake cap floor, whole GRAM', current.stakeCapFloor, (1n << 32n) - 1n)
    if (stakeCapFloor == null) return

    if (stakeCapFloor > 0n && stakeCapFloor < minRequestStake) {
        ui.write(
            c.red('The cap floor must be 0 or at least the minimum stake; the contract refuses it. Nothing was sent.'),
        )
        return
    }
    const next = { poolFloorRate, minRequestStake, stakeCapFloor }
    if (
        next.poolFloorRate === current.poolFloorRate &&
        next.minRequestStake === current.minRequestStake &&
        next.stakeCapFloor === current.stakeCapFloor
    ) {
        ui.write(c.grey('Already set to those values. Nothing was sent.'))
        return
    }

    console.info()
    show(c, 'new', next)
    console.info()
    const confirm = await ui.input('Type "yes" to send')
    if (confirm.trim() !== 'yes') {
        ui.write(c.red('Aborted. Nothing was sent.'))
        return
    }

    await treasury.sendSetAuctionFloorsV2(provider.sender(), { value: '0.1', ...next })
    ui.write(c.green('Sent. Check with showState that the floors read as above.'))
}

function show(
    c: ReturnType<typeof makePalette>,
    label: string,
    v: { poolFloorRate: bigint; minRequestStake: bigint; stakeCapFloor: bigint },
) {
    const floor = (x: bigint, unit: string) => (x > 0n ? c.yellow(x.toLocaleString() + unit) : c.grey('off'))
    console.info(
        '  %s pool_floor_rate %s   min_request_stake %s   stake_cap_floor %s',
        c.grey(label + ':'),
        v.poolFloorRate > 0n ? c.yellow(perMillion(v.poolFloorRate) + ' GRAM per million lent') : c.grey('off'),
        floor(v.minRequestStake, ' GRAM'),
        floor(v.stakeCapFloor, ' GRAM'),
    )
}

// A rate in nanoGRAM per GRAM lent as GRAM per million lent, which is the same number over 1,000.
function perMillion(rate: bigint): string {
    return `${(rate / 1000n).toString()}.${(rate % 1000n).toString().padStart(3, '0')}`
}
