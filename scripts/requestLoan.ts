import { Address, beginCell, toNano } from '@ton/core'
import { Treasury } from '../wrappers/Treasury'
import { NetworkProvider } from '@ton/blueprint'

export async function run(provider: NetworkProvider) {
    const ui = provider.ui()

    const addressString = await ui.input("treasury's friendly address")
    const treasuryAddress = Address.parse(addressString)
    const treasury = provider.open(Treasury.createFromAddress(treasuryAddress))

    const roundSince = BigInt(await ui.input('participation round'))
    const value = toNano(await ui.input('value'))
    const loanAmount = toNano(await ui.input('loan amount'))
    // The bid in the seat fee auction: the GRAM offered to Hipo for this loan. Bids rank by seat fee per
    // GRAM lent, and it must be at least the minimum seat rate times the loan (exit 114 otherwise).
    const seatFee = toNano(await ui.input('seat fee: GRAM offered to Hipo for this loan'))
    ui.write(`Seat fee rate: ${formatPerMillion(seatFee, loanAmount)} GRAM per million lent`)
    // Required since the stake-cap release; the treasury code before it refuses a body that carries it.
    const maxStake = toNano((await ui.input('max stake: loan + accrue + collateral (default: 0, no cap)')) || '0')
    const maxFactor = BigInt((await ui.input('max factor (default: 65536)')) || '65536')
    const adnlAddress = BigInt('0x' + (await ui.input('adnl address')))
    const validatorPubkey = BigInt('0x' + (await ui.input('validator pubkey')))
    const signature = BigInt('0x' + (await ui.input('signature')))

    await treasury.sendRequestLoanV2(provider.sender(), {
        value,
        roundSince,
        loanAmount,
        seatFee,
        maxStake,
        newStakeMsg: beginCell()
            .storeUint(validatorPubkey, 256)
            .storeUint(roundSince, 32)
            .storeUint(maxFactor, 32)
            .storeUint(adnlAddress, 256)
            .storeRef(beginCell().storeUint(signature, 512))
            .endCell(),
    })

    ui.write('Done')
}

// GRAM per million GRAM lent, with three decimals: the unit showState and the setter scripts use.
function formatPerMillion(seatFee: bigint, loanAmount: bigint): string {
    if (loanAmount <= 0n) {
        return 'n/a'
    }
    // The rate in nanoGRAM per GRAM lent, seatFee * 1e9 / loanAmount, is thousandths of a GRAM per million.
    const milli = (seatFee * 1_000_000_000n) / loanAmount
    return `${(milli / 1000n).toString()}.${(milli % 1000n).toString().padStart(3, '0')}`
}
