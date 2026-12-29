import { Address } from '@ton/core'
import { Treasury } from '../wrappers/Treasury'
import { NetworkProvider } from '@ton/blueprint'

export async function run(provider: NetworkProvider) {
    const ui = provider.ui()

    console.info('Withdraw the surplus of an old parent or of the Librarian. It goes to the governor.')

    const addressString = await ui.input('Enter the friendly address of the treasury')
    const treasuryAddress = Address.parse(addressString)
    const treasury = provider.open(Treasury.createFromAddress(treasuryAddress))

    const destinationString = await ui.input('Enter the friendly address of the contract to withdraw from')
    const destinationAddress = Address.parse(destinationString)

    // The Librarian is the only one of these contracts on the masterchain.
    if (destinationAddress.workChain === -1) {
        ui.write(
            [
                '',
                'WARNING: this is a masterchain address, so it is taken to be the Librarian.',
                'It publishes the library code that hGRAM wallets, bills and collections run on.',
                'This withdrawal leaves it 1 GRAM, which pays its storage for about 9 days. About a day later',
                'any bounceable message, from anyone, freezes it, and a frozen Librarian cannot be restored',
                '(TON global version 18). Every contract that still runs on library code then stops for good.',
                'Go on only when no contract uses library code any more, old wallets included.',
                '',
            ].join('\n'),
        )
        const confirm = await ui.input('Withdraw from the Librarian anyway? [yN]')
        if (confirm.trim().toLowerCase() !== 'y') {
            ui.write('Aborted')
            return
        }
    }

    await treasury.sendProxyWithdrawSurplus(provider.sender(), { value: '0.1', destination: destinationAddress })

    ui.write('Done')
}
