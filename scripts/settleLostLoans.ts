import { Address, Cell, Dictionary } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { Participation, ParticipationState, Treasury } from '../wrappers/Treasury'
import { Elector } from '../wrappers/elector-test/Elector'

// The config contract. Its data holds the blockchain config dictionary as its first ref; config 1 there is
// the elector's address.
const configAddress = Address.parse('-1:5555555555555555555555555555555555555555555555555555555555555555')

export interface LostLoan {
    borrower: Address
    loan: Address
    // staked: put back after a no-credit answer, or not asked yet; recovering: asked, no answer yet, or
    // answered and parked until the batch settles the round (then it is in accrued too)
    stage: 'staked' | 'recovering'
    credit: bigint
}

export interface LostLoansCheck {
    state: ParticipationState | undefined
    loans: LostLoan[]
    // the round's election is still among the elector's past elections, so its stakes are still frozen
    electionFrozen: boolean
    // why giving up now would be wrong; empty when settle_lost_loans may be sent
    refusals: string[]
}

// The getters the check reads, so a sandbox contract can stand in for the chain in tests.
export interface TreasuryReader {
    getParticipation(roundSince: bigint): Promise<Participation>
    getLoanAddress(borrower: Address, roundSince: bigint): Promise<Address>
}

export interface ElectorReader {
    getCredit(loan: Address): Promise<bigint>
    getPastElectionIds(): Promise<bigint[]>
}

// Reads what settle_lost_loans cannot see: the elector's pending credit for each loan of the round, and
// whether the round's election still holds frozen stakes. Giving up while either is true would book as a
// loss a stake that is still coming back.
export async function checkLostLoans(
    treasury: TreasuryReader,
    elector: ElectorReader,
    roundSince: bigint,
): Promise<LostLoansCheck> {
    const participation = await treasury.getParticipation(roundSince)
    const loans: LostLoan[] = []
    const stages: ['staked' | 'recovering', typeof participation.staked][] = [
        ['staked', participation.staked],
        ['recovering', participation.recovering],
    ]
    for (const [stage, requests] of stages) {
        for (const key of requests?.keys() ?? []) {
            const borrower = new Address(0, Buffer.from(key.toString(16).padStart(64, '0'), 'hex'))
            const loan = await treasury.getLoanAddress(borrower, roundSince)
            const credit = await elector.getCredit(loan)
            loans.push({ borrower, loan, stage, credit })
        }
    }
    const electionFrozen = (await elector.getPastElectionIds()).includes(roundSince)

    const refusals: string[] = []
    if (participation.state !== ParticipationState.Recovering) {
        refusals.push('the round is not recovering, so the treasury refuses settle_lost_loans')
    }
    for (const loan of loans) {
        if (loan.credit > 0n) {
            refusals.push(
                `loan ${loan.loan.toString()} has ${loan.credit.toString()} nanoGRAM of credit in the elector: ` +
                    'send retry_recover_stakes instead',
            )
        }
    }
    if (electionFrozen) {
        refusals.push(
            `election ${roundSince.toString()} is still among the elector's past elections, so its stakes are ` +
                'still frozen: wait for the elector to unfreeze them, then send retry_recover_stakes',
        )
    }
    return { state: participation.state, loans, electionFrozen, refusals }
}

async function readElectorAddress(provider: NetworkProvider): Promise<Address> {
    const configState = await provider.provider(configAddress).getState()
    if (configState.state.type !== 'active' || configState.state.data == null) {
        throw new Error('could not read the config contract')
    }
    const configDict = Dictionary.loadDirect(
        Dictionary.Keys.Int(32),
        Dictionary.Values.Cell(),
        Cell.fromBoc(configState.state.data)[0].refs[0],
    )
    const param = configDict.get(1)
    if (param == null) throw new Error('config 1 (the elector address) is missing')
    return new Address(-1, param.beginParse().loadBuffer(32))
}

export async function run(provider: NetworkProvider) {
    const ui = provider.ui()

    console.info('Sending settle_lost_loans (governor only)')
    console.info()
    console.info('This gives up waiting for the round: every loan still in staked is asked once more, and from')
    console.info('then on a no-credit answer in this round is booked as a loss (deficit), as before the retry.')

    const addressString = await ui.input('Enter the friendly address of the treasury')
    const treasuryAddress = Address.parse(addressString)
    const treasury = provider.open(Treasury.createFromAddress(treasuryAddress))

    const roundSince = BigInt(await ui.input('Enter round since'))

    const electorAddress = await readElectorAddress(provider)
    const elector = provider.open(Elector.createFromAddress(electorAddress))
    const check = await checkLostLoans(treasury, elector, roundSince)

    console.info()
    console.info('Elector: %s', electorAddress.toString())
    console.info('Round %s, state %s', roundSince.toString(), String(check.state))
    for (const loan of check.loans) {
        console.info(
            '  %s  borrower %s  loan %s  credit %s nanoGRAM',
            loan.stage.padEnd(10),
            loan.borrower.toString(),
            loan.loan.toString(),
            loan.credit.toString(),
        )
    }
    if (check.loans.length === 0) {
        console.info('  no loan is left in staked or recovering')
    }
    console.info("  the round's election is %s", check.electionFrozen ? 'still frozen in the elector' : 'not frozen')

    if (check.refusals.length > 0) {
        console.info()
        console.info('Refusing, nothing was sent:')
        for (const refusal of check.refusals) {
            console.info('  - %s', refusal)
        }
        return
    }

    console.info()
    const typed = await ui.input('To give the round up, type its round since again')
    if (typed.trim() !== roundSince.toString()) {
        console.info('Aborted, nothing was sent')
        return
    }

    await treasury.sendSettleLostLoans(provider.sender(), { value: '0.1', roundSince })

    ui.write('Done')
}
