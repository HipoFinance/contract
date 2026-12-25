import { Address, Sender } from '@ton/core'
import { DeeplinkProvider } from '@ton/blueprint/dist/network/send/DeeplinkProvider'
import { TonConnectProvider } from '@ton/blueprint/dist/network/send/TonConnectProvider'

/**
 * The same address, whose `toString` always writes the non-bounceable form (`UQ…` or `Uf…`), whatever
 * options it is given.
 *
 * Blueprint's TON Connect and deeplink senders ignore the `bounce` option and hand the wallet
 * `address.toString(…)`, and the wallet takes the bounce flag from that form. An `Address` freezes
 * itself, so its own `toString` cannot be replaced: the result inherits from the given address and
 * has its own `toString`. `workChain`, `hash`, `equals` and `instanceof Address` work as before, so a
 * message built from the address's parts is unchanged.
 */
export function nonBounceable(address: Address): Address {
    const toString = (args?: { urlSafe?: boolean; bounceable?: boolean; testOnly?: boolean }): string =>
        address.toString({ ...args, bounceable: false })
    return Object.create(address, { toString: { value: toString } }) as Address
}

/**
 * Whether a Blueprint sender sends to the form of the address it is given, so that `nonBounceable`
 * makes its message non-bounceable. True only for the TON Connect and deeplink senders. The mnemonic
 * sender builds the message with `bounce: true` whatever the address, and a sender whose provider
 * cannot be read is treated the same way.
 */
export function canSendNonBounceable(sender: Sender): boolean {
    const provider: unknown = (sender as { provider?: unknown }).provider
    return provider instanceof TonConnectProvider || provider instanceof DeeplinkProvider
}
