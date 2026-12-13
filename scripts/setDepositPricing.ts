import { Address } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { Treasury } from '../wrappers/Treasury'
import { makePalette } from '../wrappers/colors'

// Sets the deposit pricing: the margin, the two measured rates, or both. See
// docs/specs/2026-12-12-deposit-price-from-recent-rewards.md, Decision 5.
//
// Worth remembering while using it:
//
//   - A deposit is priced as if the rounds that still owe their reward will pay the pool a take worked out
//     from a rate: the higher of the last two measured rates and the pool floor rate (grossed up by the
//     reward share), plus the margin. Settled rounds keep the two rates up to date by themselves. Set them by
//     hand only to seed them after the upgrade, or when the network's reward changes faster than two rounds
//     can follow (for example a large change in inflation).
//   - A part left out keeps its stored value, so a margin-only change never touches the rates, and the other
//     way round. The two rates are always set together. The margin is at most 6554 (10%), out of 65535; the
//     contract refuses more.
//   - A correction reaches only the rounds that open for lending after it. A round already open keeps its
//     pricing rate until its last loan recovers, about a day and a half.
//   - The contract accepts any rates (a ceiling tied to the floor would also block a real rise in
//     inflation), so THIS script is the guard against a typo: it refuses a rate below the pool floor rate
//     grossed up by the reward share, or above 1.5 times the higher of the current rates and that floor,
//     unless forced. To return to floor pricing, set both rates to the grossed floor rate.
//   - Before sending it prints the pricing rate the new values give and what it does to a deposit.
//   - With a multisig governor the message lands when the LAST signature is collected, hours after it was
//     proposed. A rates change carried in this message is the values typed here, so check them against the
//     settled rounds again if the order waited.

const maxRate = (1n << 24n) - 1n
const maxMargin = 6554n
const defaultMargin = 1311n

export interface RateCheck {
    ok: boolean
    // the grossed floor rate, the lowest rate accepted without force
    low: bigint
    // 1.5 x max(current rates, grossed floor rate), the highest accepted without force
    high: bigint
    problem?: string
}

// The pool floor rate (r_f, nanoGRAM per GRAM lent) as a rate per GRAM of weighted lent amount:
// ceil(r_f x 65535 / (65535 - reward share)).
export function grossedFloorRate(poolFloorRate: bigint, rewardShare: bigint): bigint {
    const divisor = 65535n - rewardShare
    return divisor > 0n ? (poolFloorRate * 65535n + divisor - 1n) / divisor : 0n
}

// The pricing rate rho_p a round opening now would get: ceil(max(last, prev, grossed floor) x (65535 + margin) / 65535),
// capped at 2^24 - 1.
export function pricingRate(rateLast: bigint, ratePrev: bigint, grossedFloor: bigint, margin: bigint): bigint {
    const base = [rateLast, ratePrev, grossedFloor].reduce((a, b) => (a > b ? a : b))
    const value = (base * (65535n + margin) + 65534n) / 65535n
    return value > maxRate ? maxRate : value
}

// The range guard of the spec: both rates within [grossed floor rate, 1.5 x max(current last, current prev,
// grossed floor rate)].
export function checkRates(
    rates: { rateLast: bigint; ratePrev: bigint },
    current: { rateLast: bigint; ratePrev: bigint },
    grossedFloor: bigint,
): RateCheck {
    const top = [current.rateLast, current.ratePrev, grossedFloor].reduce((a, b) => (a > b ? a : b))
    const high = (top * 3n) / 2n
    const low = grossedFloor
    for (const [name, rate] of [
        ['last', rates.rateLast],
        ['previous', rates.ratePrev],
    ] as const) {
        if (rate < low) {
            return {
                ok: false,
                low,
                high,
                problem: `the ${name} rate ${rate.toString()} is below the grossed floor rate ${low.toString()}`,
            }
        }
        if (rate > high) {
            return {
                ok: false,
                low,
                high,
                problem: `the ${name} rate ${rate.toString()} is above 1.5 x the current rates, ${high.toString()}`,
            }
        }
    }
    return { ok: true, low, high }
}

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
    if ((state.margin ?? -1n) < 0n) {
        ui.write(
            c.red('This treasury predates the deposit pricing (get_treasury_state has no index 37). Nothing was sent.'),
        )
        return
    }
    const current = {
        rateLast: state.rateLast ?? 0n,
        ratePrev: state.ratePrev ?? 0n,
        margin: state.margin ?? defaultMargin,
    }
    const poolFloorRate = state.poolFloorRate ?? 0n
    const grossedFloor = grossedFloorRate(poolFloorRate, state.rewardShare)

    console.info()
    console.info('  %s', c.bold('Deposit pricing'))
    console.info('  %s', c.grey('---------------'))
    show(c, 'current', current.rateLast, current.ratePrev, current.margin)
    console.info(
        '  %s %s  %s %s',
        c.grey('grossed floor rate:'),
        c.yellow(grossedFloor.toString()),
        c.grey('pricing rate for the next round:'),
        c.yellow(pricingRate(current.rateLast, current.ratePrev, grossedFloor, current.margin).toString()),
    )

    const readUint = async (question: string, max: bigint): Promise<bigint | undefined | null> => {
        const answer = (await ui.input(question)).trim()
        if (answer === '') {
            return undefined
        }
        if (!/^\d+$/.test(answer) || BigInt(answer) > max) {
            ui.write(c.red(`Not a whole number in [0, ${max.toString()}]. Nothing was sent.`))
            return null
        }
        return BigInt(answer)
    }

    const margin = await readUint(
        `New margin, out of 65535 (1311 is 2%, at most ${maxMargin.toString()}; empty keeps ${current.margin.toString()})`,
        maxMargin,
    )
    if (margin === null) return
    const rateLast = await readUint(
        'New last rate, nanoGRAM per GRAM of weighted lent amount (empty keeps both rates)',
        maxRate,
    )
    if (rateLast === null) return
    let ratePrev: bigint | undefined
    if (rateLast !== undefined) {
        const answer = await readUint(
            `New previous rate (empty: the same as the last, ${rateLast.toString()})`,
            maxRate,
        )
        if (answer === null) return
        ratePrev = answer ?? rateLast
    }
    if (margin === undefined && rateLast === undefined) {
        ui.write(c.grey('Nothing to change. Nothing was sent.'))
        return
    }

    const next = {
        rateLast: rateLast ?? current.rateLast,
        ratePrev: ratePrev ?? current.ratePrev,
        margin: margin ?? current.margin,
    }
    if (next.rateLast === current.rateLast && next.ratePrev === current.ratePrev && next.margin === current.margin) {
        ui.write(c.grey('Already set to those values. Nothing was sent.'))
        return
    }

    if (rateLast !== undefined && ratePrev !== undefined) {
        const check = checkRates({ rateLast, ratePrev }, current, grossedFloor)
        if (!check.ok) {
            console.info()
            console.info(
                '  %s',
                c.redBold(
                    'Outside the range [' +
                        check.low.toString() +
                        ', ' +
                        check.high.toString() +
                        ']: ' +
                        (check.problem ?? ''),
                ),
            )
            const force = await ui.input('Type "force" to send it anyway, or anything else to abort')
            if (force.trim() !== 'force') {
                ui.write(c.red('Aborted. Nothing was sent.'))
                return
            }
        }
    }

    const oldRho = pricingRate(current.rateLast, current.ratePrev, grossedFloor, current.margin)
    const newRho = pricingRate(next.rateLast, next.ratePrev, grossedFloor, next.margin)
    console.info()
    show(c, 'new', next.rateLast, next.ratePrev, next.margin)
    console.info(
        '  %s %s -> %s',
        c.grey('pricing rate of a round opening after this:'),
        oldRho.toString(),
        c.yellowBold(newRho.toString()),
    )
    // What the take of 1M GRAM lent (weighted by the reward share, the worst case b = 0) changes by, which is
    // what a deposit pays more (or less) while that loan owes its reward.
    const perMillion = (Number(newRho - oldRho) * 1_000_000) / 1e9
    console.info(
        '  %s %s GRAM',
        c.grey('change in the pending take per 1M GRAM lent (b = 0):'),
        c.yellowBold(perMillion.toFixed(3)),
    )
    console.info(
        '  %s',
        c.grey('A deposit pays more (or less) by that much per 1M lent while the round owes, as a share of the pool.'),
    )
    console.info('  %s', c.grey('It reaches the rounds that open after it lands, not the ones already open.'))

    console.info()
    const confirm = await ui.input('Type "yes" to send')
    if (confirm.trim() !== 'yes') {
        ui.write(c.red('Aborted. Nothing was sent.'))
        return
    }

    await treasury.sendSetDepositPricing(provider.sender(), {
        value: '0.1',
        margin,
        rates: rateLast !== undefined && ratePrev !== undefined ? { rateLast, ratePrev } : undefined,
    })
    ui.write(c.green('Sent. Check with showState that the rates and the margin read as above.'))
}

function show(c: ReturnType<typeof makePalette>, label: string, rateLast: bigint, ratePrev: bigint, margin: bigint) {
    console.info(
        '  %s last rate %s   previous rate %s   margin %s %s',
        c.grey(label + ':'),
        c.yellow(rateLast.toString()),
        c.yellow(ratePrev.toString()),
        c.yellow(margin.toString()),
        c.grey(`/ 65535 (${((Number(margin) / 65535) * 100).toFixed(2)}%)`),
    )
}
