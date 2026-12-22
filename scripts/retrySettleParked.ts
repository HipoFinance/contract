import { Address } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { ParticipationState, Treasury, parkedAnswers } from '../wrappers/Treasury'

// Restarts the batch settlement of a recovering round whose settle_parked_loans chain stopped: every answer is
// in and parked, but nothing settles them. The treasury refuses it unless the round is recovering with no answer
// outstanding (staked empty, size 0) and some answer parked. See
// docs/specs/2026-12-16-recovery-retry-and-governance-guards.md, Decision 10.
export async function run(provider: NetworkProvider) {
    const ui = provider.ui()

    console.info('Sending retry_settle_parked (halter or governor)')
    console.info()
    console.info(
        'This restarts the batch that settles the parked answers of a recovering round, from the lowest address.',
    )
    console.info('A loan the stopped chain already settled is not settled again.')

    const addressString = await ui.input('Enter the friendly address of the treasury')
    const treasuryAddress = Address.parse(addressString)
    const treasury = provider.open(Treasury.createFromAddress(treasuryAddress))

    const roundSince = BigInt(await ui.input('Enter round since'))
    const participation = await treasury.getParticipation(roundSince)
    const staked = participation.staked?.size ?? 0
    const recovering = participation.recovering?.size ?? 0
    const parked = parkedAnswers(participation.accrued)

    console.info()
    console.info('Round %s, state %s', roundSince.toString(), String(participation.state))
    console.info('  answers outstanding (size): %s', String(participation.size ?? 0n))
    console.info('  loans in staked:            %s', staked.toString())
    console.info('  loans in recovering:        %s', recovering.toString())
    console.info('  parked answers:             %s', parked.size.toString())
    for (const [key, answer] of parked) {
        const borrower = new Address(0, Buffer.from(key.toString(16).padStart(64, '0'), 'hex'))
        console.info(
            '    borrower %s  incoming %s  elector value %s nanoGRAM',
            borrower.toString(),
            answer.incoming.toString(),
            answer.electorValue.toString(),
        )
    }

    const refusals: string[] = []
    if (participation.state !== ParticipationState.Recovering) {
        refusals.push('the round is not recovering')
    }
    if ((participation.size ?? 0n) !== 0n || staked > 0) {
        refusals.push(
            'an answer is still outstanding: send retry_recover_stakes with scripts/retryRecoverStakes.ts ' +
                '(it attaches the fee the treasury requires), or settle_lost_loans if the stake is gone',
        )
    }
    if (parked.size === 0) {
        refusals.push('no answer is parked')
    }
    if (refusals.length > 0) {
        console.info()
        console.info('Refusing, nothing was sent (the treasury would refuse it too):')
        for (const refusal of refusals) {
            console.info('  - %s', refusal)
        }
        return
    }

    console.info()
    const typed = await ui.input('To restart the batch, type the round since again')
    if (typed.trim() !== roundSince.toString()) {
        console.info('Aborted, nothing was sent')
        return
    }

    await treasury.sendRetrySettleParked(provider.sender(), { value: '0.1', roundSince })

    ui.write('Done')
}
