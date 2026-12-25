import { Address, beginCell, fromNano, toNano } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { op } from '../wrappers/common'
import { makePalette } from '../wrappers/colors'
import { canSendNonBounceable, nonBounceable } from '../wrappers/nonBounceable'

export async function run(provider: NetworkProvider) {
    const ui = provider.ui()

    console.info('Top-Up')
    const network = provider.network()
    ui.write(`Network: ${network}`)

    const addressString = await ui.input('Enter the friendly address of the contract')
    const amount = await ui.input('Enter the top-up amount in GRAM')
    const answer = await ui.input('Send non-bounceable? [yN]')
    const sendNonBounceable = ['y', 'yes'].includes(answer.trim().toLowerCase())

    const parsed = Address.parse(addressString)
    if ((network === 'mainnet' || network === 'testnet') && Address.isFriendly(addressString)) {
        const testOnlyAddress = Address.parseFriendly(addressString).isTestOnly
        if (testOnlyAddress !== (network === 'testnet')) {
            const written = testOnlyAddress ? 'testnet' : 'mainnet'
            const otherForms = network === 'testnet' ? 'kQ/0Q, kf/0f' : 'EQ/UQ, Ef/Uf'
            ui.write(
                `This address is written in its ${written} form, but the network is ${network}. If the network is ` +
                    `right, give the address in its ${network} form (${otherForms}); if not, run with --${written}.`,
            )
            return
        }
    }
    const sender = provider.sender()
    if (sendNonBounceable && !canSendNonBounceable(sender)) {
        ui.write(
            'This sender cannot send non-bounceable: Blueprint signs mnemonic wallets with bounce: true ' +
                'whatever the address. Run again with --tonconnect or --deeplink.',
        )
        return
    }
    if (sendNonBounceable && !Address.isFriendly(addressString)) {
        ui.write(
            'Give the friendly address for a non-bounceable top-up. A raw address has no checksum, and a ' +
                'non-bounceable top-up to a mistyped address stays there instead of coming back.',
        )
        return
    }
    if (sendNonBounceable) {
        const color = makePalette()
        const warning = [
            'Send more than the storage debt, with a margin for gas.',
            'A smaller top-up goes to the debt, and the account still freezes if more than 0.1 GRAM of it is left.',
            'On an account that is already frozen, more than 1 GRAM left deletes it.',
            'This top-up does not unfreeze a frozen account.',
        ]
        ui.write('\n' + warning.map((sentence) => '    ' + color.yellow(sentence)).join('\n') + '\n')
    }

    const to = sendNonBounceable ? nonBounceable(parsed) : parsed
    const testOnly = network === 'testnet'
    const form = sendNonBounceable ? 'non-bounceable' : 'bounceable'
    const confirm = await ui.input(
        `Send ${fromNano(toNano(amount))} GRAM to ${to.toString({ testOnly })} (${form}) on ${network} ? [yN]`,
    )
    if (confirm.toLowerCase() !== 'y') {
        return
    }

    await sender.send({
        value: toNano(amount),
        to,
        body: beginCell().storeUint(op.topUp, 32).storeUint(0, 64).endCell(),
    })

    const explorer =
        network === 'testnet' || network === 'tetra' ? `https://${network}.tonviewer.com` : 'https://tonviewer.com'
    ui.write(`Check that the incoming message shows bounce: ${String(!sendNonBounceable)}:`)
    ui.write(`${explorer}/${parsed.toRawString()}`)
    ui.write('Done')
}
