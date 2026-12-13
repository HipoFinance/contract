import { Address } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { Treasury } from '../wrappers/Treasury'
import { makePalette } from '../wrappers/colors'

// Sets the assumed fine part f_g: the governor's floor under config 40's proportional fine, used only to size
// top-ups (the leftover a round shares among its winners). See docs/specs/2026-12-12-leftover-top-up-share-only.md,
// Decision 4.
//
// Worth remembering while using it:
//
//   - f_g is in units of 2^-32 per nanoGRAM of stake: a fine of f_g / 2^32 of the stake, on top of the flat
//     part. 0 (the default) assumes no proportional fine, which is true on mainnet while config 40 is absent.
//     2^32 - 1 assumes a fine of the whole stake and in effect turns top-ups off.
//   - It never lowers the fine below config 40's own part, and it is not read by the bid check in
//     request_loan_v2. It reaches the next decide message; a top-up already stored is not undone.
//   - Raise it as soon as a config 40 proposal with a proportional part appears, or a mytonctrl or lite-client
//     release changes which complaint fines validators vote for. The value is the largest proportional part
//     any branch of the new config (severity, long, medium) can give, times 8/7 (the lite-client accepts a
//     suggested fine up to 8/7 of its own), clamped at 2^32 - 1. Type it here as that fraction, for example
//     "1/64", and the script applies the 8/7. Once config 40 is live, keep f_g at that value rather than 0.
//   - The upgrade batch sets it to 2^32 - 1 for the upgrade round, and the governor sets it back to 0 once
//     that round has left distributing (scripts/upgrade_treasury.md).
//   - The governor may set any value; the halter may only raise it (this script sends from the connected
//     wallet, whichever it is, and the treasury refuses a lower value from the halter).

const maxFinePart = (1n << 32n) - 1n

// The fine part for a proportional fine p / q of the stake, with the lite-client's 8/7 margin, clamped.
export function finePartFromFraction(p: bigint, q: bigint): bigint {
    const value = (p * 8n * (1n << 32n) + 7n * q - 1n) / (7n * q)
    return value > maxFinePart ? maxFinePart : value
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
    if ((state.assumedFine ?? -1n) < 0n) {
        ui.write(
            c.red('This treasury predates the assumed fine (get_treasury_state has no index 38). Nothing was sent.'),
        )
        return
    }
    const current = state.assumedFine ?? 0n

    console.info()
    console.info('  %s', c.bold('Assumed fine part'))
    console.info('  %s', c.grey('-----------------'))
    show(c, 'current', current)

    const answer = (
        await ui.input(
            'New assumed fine part: a whole number [0 to 4294967295], "off" for 4294967295 (top-ups off), or a fraction p/q of the stake, such as 1/64 (the 8/7 margin is added)',
        )
    ).trim()
    let next: bigint
    if (answer === 'off') {
        next = maxFinePart
    } else if (/^\d+\/\d+$/.test(answer)) {
        const [p, q] = answer.split('/').map(BigInt)
        if (q === 0n) {
            ui.write(c.red('The denominator is 0. Nothing was sent.'))
            return
        }
        next = finePartFromFraction(p, q)
    } else if (/^\d+$/.test(answer) && BigInt(answer) <= maxFinePart) {
        next = BigInt(answer)
    } else {
        ui.write(c.red('Not a whole number in [0, 4294967295], "off" or a fraction. Nothing was sent.'))
        return
    }
    if (next === current) {
        ui.write(c.grey('Already set to that value. Nothing was sent.'))
        return
    }

    console.info()
    show(c, 'new', next)
    if (next === maxFinePart) {
        console.info('  %s', c.yellowBold('This turns top-ups off: the leftover of every round after it waits unlent.'))
    } else if (next < current) {
        console.info(
            '  %s',
            c.yellowBold('This LOWERS the assumed fine, so top-ups may be larger. Make sure no config 40 proposal or'),
        )
        console.info(
            '  %s',
            c.yellowBold('release that changes the complaint fine is pending, and that the upgrade round has settled.'),
        )
    }

    console.info()
    const confirm = await ui.input('Type "yes" to send')
    if (confirm.trim() !== 'yes') {
        ui.write(c.red('Aborted. Nothing was sent.'))
        return
    }

    await treasury.sendSetAssumedFine(provider.sender(), { value: '0.1', finePart: next })
    ui.write(c.green('Sent. Check with showState that the assumed fine reads ' + next.toString() + '.'))
}

function show(c: ReturnType<typeof makePalette>, label: string, v: bigint) {
    console.info(
        '  %s %s %s',
        c.grey(label + ':'),
        c.yellow(v.toString()),
        c.grey(`/ 2^32  (${((Number(v) / 2 ** 32) * 100).toPrecision(4)}% of the stake)`),
    )
}
