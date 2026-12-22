import { Address, fromNano, toNano } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { ParticipationState, Treasury } from '../wrappers/Treasury'

// Asks a recovering round's loans in staked again. The sender pays for the attempt: the treasury refuses
// (exit 101) a message carrying less than get_retry_recover_stakes_fee, which is the round's size times the
// recover_stake_fee and the treasury's gas for each loan, plus one max_gas_fee. The script attaches that
// value plus 0.05 GRAM, in case network prices move before the message lands. What is not spent stays as
// surplus. See docs/specs/2026-12-16-recovery-retry-and-governance-guards.md, Decision 1.
export async function run(provider: NetworkProvider) {
    const ui = provider.ui()

    console.info('Sending retry_recover_stakes (halter or governor)')

    const addressString = await ui.input('Enter the friendly address of the treasury')
    const treasuryAddress = Address.parse(addressString)
    const treasury = provider.open(Treasury.createFromAddress(treasuryAddress))

    const roundSince = BigInt(await ui.input('Enter round since'))
    const participation = await treasury.getParticipation(roundSince)
    const fee = await treasury.getRetryRecoverStakesFee(roundSince)
    const value = fee + toNano('0.05')

    console.info()
    console.info('Round %s, state %s', roundSince.toString(), String(participation.state))
    console.info('  answers outstanding (size): %s', String(participation.size ?? 0n))
    console.info('  loans in staked:            %s', String(participation.staked?.size ?? 0))
    console.info('  fee the treasury requires:  %s GRAM', fromNano(fee))
    console.info('  value to attach:            %s GRAM', fromNano(value))

    if (participation.state !== ParticipationState.Recovering) {
        console.info()
        console.info('Refusing, nothing was sent: the round is not recovering, and the treasury would refuse it too.')
        return
    }

    await treasury.sendRetryRecoverStakes(provider.sender(), { value, roundSince })

    ui.write('Done')
}
