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
//     from a rate: the higher of the last two measured rates, plus the margin. Settled rounds keep the two
//     rates up to date by themselves. Set them by hand only to seed them after the upgrade, or when the
//     network's reward changes faster than two rounds can follow (for example a large change in inflation).
//   - The same two rates give the pool floor of every bid (min_payment, index 34 of get_treasury_state), so a
//     change here moves the floor of each bid placed after it. Borrowers read it: tell them first.
//   - A part left out keeps its stored value, so a margin-only change never touches the rates, and the other
//     way round. The two rates are always set together. The margin is at most 6554 (10%), out of 65535; the
//     contract refuses more.
//   - A correction reaches only the rounds that open for lending after it. A round already open keeps its
//     pricing rate until its last loan recovers, about a day and a half.
//   - The contract accepts any rates, so THIS script is the guard against a typo: it refuses a rate of 0, below
//     90% or above 125% of the higher of the current rates, unless forced (with both current rates 0 the upper
//     bound does not apply, to allow the first seeding). It prints the floor the new rates give per 1M lent.
//   - Before sending it prints the pricing rate the new values give and what it does to a deposit.
//   - With a multisig governor the message lands when the LAST signature is collected, hours after it was
//     proposed. A rates change carried in this message is the values typed here, so check them against the
//     settled rounds again if the order waited.

const maxRate = (1n << 24n) - 1n
const maxMargin = 6554n
const defaultMargin = 1311n

export interface RateCheck {
    ok: boolean
    // 90% of max(current rates), the lowest accepted without force
    low: bigint
    // 125% of max(current rates), the highest accepted without force (0: no upper bound, nothing is seeded yet)
    high: bigint
    problem?: string
}

// The pool floor rate, nanoGRAM per GRAM lent, rounded up, as the contract computes index 34.
export function floorRate(
    rates: { lastMeasuredRate: bigint; previousMeasuredRate: bigint },
    rewardShare: bigint,
): bigint {
    const base =
        rates.lastMeasuredRate > rates.previousMeasuredRate ? rates.lastMeasuredRate : rates.previousMeasuredRate
    return (base * (65535n - rewardShare) + 65534n) / 65535n
}

// The pricing rate a round opening now would get: ceil(max(last, previous) x (65535 + margin) / 65535), capped
// at 2^24 - 1.
export function pricingRate(lastMeasuredRate: bigint, previousMeasuredRate: bigint, margin: bigint): bigint {
    const base = lastMeasuredRate > previousMeasuredRate ? lastMeasuredRate : previousMeasuredRate
    const value = (base * (65535n + margin) + 65534n) / 65535n
    return value > maxRate ? maxRate : value
}

// The range guard: each new rate is not 0 and lies within [90%, 125%] of max(current last, current previous).
export function checkRates(
    rates: { lastMeasuredRate: bigint; previousMeasuredRate: bigint },
    current: { lastMeasuredRate: bigint; previousMeasuredRate: bigint },
): RateCheck {
    const top =
        current.lastMeasuredRate > current.previousMeasuredRate
            ? current.lastMeasuredRate
            : current.previousMeasuredRate
    const low = (top * 9n + 9n) / 10n
    const high = (top * 5n + 3n) / 4n
    for (const [name, rate] of [
        ['last', rates.lastMeasuredRate],
        ['previous', rates.previousMeasuredRate],
    ] as const) {
        if (rate === 0n) {
            return { ok: false, low, high, problem: `the ${name} rate is 0, which gives every bid a floor of 0` }
        }
        if (rate < low) {
            return {
                ok: false,
                low,
                high,
                problem: `the ${name} rate ${rate.toString()} is below 90% of the current rates`,
            }
        }
        if (high > 0n && rate > high) {
            return {
                ok: false,
                low,
                high,
                problem: `the ${name} rate ${rate.toString()} is above 125% of the current rates`,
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
        lastMeasuredRate: state.lastMeasuredRate ?? 0n,
        previousMeasuredRate: state.previousMeasuredRate ?? 0n,
        margin: state.margin ?? defaultMargin,
    }

    console.info()
    console.info('  %s', c.bold('Deposit pricing'))
    console.info('  %s', c.grey('---------------'))
    show(c, 'current', current.lastMeasuredRate, current.previousMeasuredRate, current.margin)
    console.info(
        '  %s %s  %s %s',
        c.grey('pool floor rate (index 34):'),
        c.yellow(floorRate(current, state.rewardShare).toString()),
        c.grey('pricing rate for the next round:'),
        c.yellow(pricingRate(current.lastMeasuredRate, current.previousMeasuredRate, current.margin).toString()),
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
    const lastMeasuredRate = await readUint(
        'New last rate, nanoGRAM per GRAM of weighted lent amount (empty keeps both rates)',
        maxRate,
    )
    if (lastMeasuredRate === null) return
    let previousMeasuredRate: bigint | undefined
    if (lastMeasuredRate !== undefined) {
        const answer = await readUint(
            `New previous rate (empty: the same as the last, ${lastMeasuredRate.toString()})`,
            maxRate,
        )
        if (answer === null) return
        previousMeasuredRate = answer ?? lastMeasuredRate
    }
    if (margin === undefined && lastMeasuredRate === undefined) {
        ui.write(c.grey('Nothing to change. Nothing was sent.'))
        return
    }

    const next = {
        lastMeasuredRate: lastMeasuredRate ?? current.lastMeasuredRate,
        previousMeasuredRate: previousMeasuredRate ?? current.previousMeasuredRate,
        margin: margin ?? current.margin,
    }
    if (
        next.lastMeasuredRate === current.lastMeasuredRate &&
        next.previousMeasuredRate === current.previousMeasuredRate &&
        next.margin === current.margin
    ) {
        ui.write(c.grey('Already set to those values. Nothing was sent.'))
        return
    }

    if (lastMeasuredRate !== undefined && previousMeasuredRate !== undefined) {
        const check = checkRates({ lastMeasuredRate, previousMeasuredRate }, current)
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

    const oldRho = pricingRate(current.lastMeasuredRate, current.previousMeasuredRate, current.margin)
    const newRho = pricingRate(next.lastMeasuredRate, next.previousMeasuredRate, next.margin)
    console.info()
    show(c, 'new', next.lastMeasuredRate, next.previousMeasuredRate, next.margin)
    console.info(
        '  %s %s -> %s GRAM',
        c.grey('pool floor of 1M GRAM lent (every bid after this lands):'),
        ((Number(floorRate(current, state.rewardShare)) * 1_000_000) / 1e9).toFixed(3),
        c.yellowBold(((Number(floorRate(next, state.rewardShare)) * 1_000_000) / 1e9).toFixed(3)),
    )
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
        rates:
            lastMeasuredRate !== undefined && previousMeasuredRate !== undefined
                ? { lastMeasuredRate, previousMeasuredRate }
                : undefined,
    })
    ui.write(c.green('Sent. Check with showState that the rates and the margin read as above.'))
}

function show(
    c: ReturnType<typeof makePalette>,
    label: string,
    lastMeasuredRate: bigint,
    previousMeasuredRate: bigint,
    margin: bigint,
) {
    console.info(
        '  %s last rate %s   previous rate %s   margin %s %s',
        c.grey(label + ':'),
        c.yellow(lastMeasuredRate.toString()),
        c.yellow(previousMeasuredRate.toString()),
        c.yellow(margin.toString()),
        c.grey(`/ 65535 (${((Number(margin) / 65535) * 100).toFixed(2)}%)`),
    )
}
