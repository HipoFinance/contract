import { Address, Cell, Sender, SenderArguments, toNano } from '@ton/core'
import { mnemonicNew } from '@ton/crypto'
import { createNetworkProvider, NetworkProvider, tonDeepLink, UIProvider } from '@ton/blueprint'
import { MnemonicProvider } from '@ton/blueprint/dist/network/send/MnemonicProvider'
import { TonConnectProvider } from '@ton/blueprint/dist/network/send/TonConnectProvider'
import { DeeplinkProvider } from '@ton/blueprint/dist/network/send/DeeplinkProvider'
import { canSendNonBounceable, nonBounceable } from '../wrappers/nonBounceable'
import { op } from '../wrappers/common'
import { run as runTopUp } from '../scripts/topUp'

// The Librarian on mainnet, in its three spellings.
const bounceableForm = 'Ef-KhrzdZChlJiLZj2e1noxqrZ1rL6kGA4FWfW0SNhIfWKVV'
const nonBounceableForm = 'Uf-KhrzdZChlJiLZj2e1noxqrZ1rL6kGA4FWfW0SNhIfWPiQ'
const rawForm = '-1:8a86bcdd6428652622d98f67b59e8c6aad9d6b2fa9060381567d6d1236121f58'

// A UI that answers `input` from a list and records what is written.
function scriptedUi(answers: string[] = []) {
    const written: string[] = []
    const ui = {
        write: (message: string) => {
            written.push(message)
        },
        input: (message: string) => {
            written.push(message)
            const answer = answers.shift()
            if (answer === undefined) {
                throw new Error('unexpected question: ' + message)
            }
            return Promise.resolve(answer)
        },
        prompt: () => Promise.resolve(true),
        setActionPrompt: () => undefined,
        clearActionPrompt: () => undefined,
    }
    return { ui: ui as unknown as UIProvider, written }
}

type Args = Parameters<typeof createNetworkProvider>[1]

describe('nonBounceable', () => {
    const address = Address.parse(bounceableForm)

    it('writes the non-bounceable form for every set of options', () => {
        const result = nonBounceable(address)
        expect(result.toString()).toBe(nonBounceableForm)
        expect(result.toString({ urlSafe: true, testOnly: false })).toBe(nonBounceableForm)
        expect(result.toString({ bounceable: true })).toBe(nonBounceableForm)
        expect(result.toString({ testOnly: true })).toBe(address.toString({ testOnly: true, bounceable: false }))
    })

    it('is still the same address', () => {
        const result = nonBounceable(address)
        expect(result.equals(address)).toBe(true)
        expect(address.equals(result)).toBe(true)
        expect(result).toBeInstanceOf(Address)
        expect(Address.isAddress(result)).toBe(true)
        expect(result.workChain).toBe(-1)
        expect(result.hash.equals(address.hash)).toBe(true)
        expect(result.toRawString()).toBe(rawForm)
        // The given address is left as it was.
        expect(address.toString()).toBe(bounceableForm)
    })

    it("gives a non-bounceable link through Blueprint's own tonDeepLink", () => {
        const body = new Cell()
        expect(tonDeepLink(nonBounceable(address), toNano('1'), body)).toMatch(
            new RegExp(`^ton://transfer/${nonBounceableForm}\\?`),
        )
        expect(tonDeepLink(address, toNano('1'), body)).toMatch(new RegExp(`^ton://transfer/${bounceableForm}\\?`))
    })

    it('reaches the TON Connect wallet in the non-bounceable form', async () => {
        const sent: { messages: { address: string }[] }[] = []
        const provider = Object.create(TonConnectProvider.prototype) as TonConnectProvider
        Object.assign(provider, {
            ui: scriptedUi().ui,
            connector: {
                sendTransaction: (transaction: { messages: { address: string }[] }) => {
                    sent.push(transaction)
                    return Promise.resolve({})
                },
            },
        })
        await provider.sendTransaction(nonBounceable(address), toNano('1'), new Cell())
        await provider.sendTransaction(address, toNano('1'), new Cell())
        expect(sent.map((transaction) => transaction.messages[0]?.address)).toEqual([nonBounceableForm, bounceableForm])
    })
})

describe('canSendNonBounceable', () => {
    const savedMnemonic = process.env.WALLET_MNEMONIC
    const savedVersion = process.env.WALLET_VERSION

    afterEach(() => {
        if (savedMnemonic === undefined) delete process.env.WALLET_MNEMONIC
        else process.env.WALLET_MNEMONIC = savedMnemonic
        if (savedVersion === undefined) delete process.env.WALLET_VERSION
        else process.env.WALLET_VERSION = savedVersion
    })

    it("is false for Blueprint's mnemonic sender", async () => {
        // A fresh random wallet, made here and thrown away; no network call is made.
        process.env.WALLET_MNEMONIC = (await mnemonicNew()).join(' ')
        process.env.WALLET_VERSION = 'v4'
        const provider = await createNetworkProvider(scriptedUi().ui, { '--mainnet': true, '--mnemonic': true } as Args)
        const sender = provider.sender()
        expect((sender as unknown as { provider: unknown }).provider).toBeInstanceOf(MnemonicProvider)
        expect(canSendNonBounceable(sender)).toBe(false)
    })

    it("is true for Blueprint's deeplink sender", async () => {
        const provider = await createNetworkProvider(scriptedUi().ui, { '--mainnet': true, '--deeplink': true } as Args)
        const sender = provider.sender()
        expect((sender as unknown as { provider: unknown }).provider).toBeInstanceOf(DeeplinkProvider)
        expect(canSendNonBounceable(sender)).toBe(true)
    })

    it('is true for a sender backed by TON Connect', () => {
        const provider = Object.create(TonConnectProvider.prototype) as TonConnectProvider
        expect(canSendNonBounceable({ provider, send: () => Promise.resolve() } as unknown as Sender)).toBe(true)
    })

    it('is false for a sender whose provider cannot be read', () => {
        expect(canSendNonBounceable({ send: () => Promise.resolve() })).toBe(false)
        expect(canSendNonBounceable({ provider: {}, send: () => Promise.resolve() } as unknown as Sender)).toBe(false)
    })
})

describe('topUp script', () => {
    // A provider whose sender records what it is asked to send.
    function fakeProvider(answers: string[], provider?: unknown, network = 'mainnet') {
        const { ui, written } = scriptedUi(answers)
        const sent: SenderArguments[] = []
        const sender = {
            provider,
            send: (args: SenderArguments) => {
                sent.push(args)
                return Promise.resolve()
            },
        }
        const networkProvider = {
            ui: () => ui,
            sender: () => sender,
            network: () => network,
        } as unknown as NetworkProvider
        return { networkProvider, written, sent }
    }

    it('sends bounceable by default, as before', async () => {
        const { networkProvider, written, sent } = fakeProvider([bounceableForm, '2.5', '', 'y'])
        await runTopUp(networkProvider)
        expect(sent).toHaveLength(1)
        const args = sent[0]
        expect(args.to.toString()).toBe(bounceableForm)
        expect(args.value).toBe(toNano('2.5'))
        expect(args.bounce).toBeUndefined()
        const body = args.body?.beginParse()
        expect(body?.loadUint(32)).toBe(op.topUp)
        expect(body?.loadUint(64)).toBe(0)
        expect(body?.remainingBits).toBe(0)
        expect(written).toContain(`Send 2.5 GRAM to ${bounceableForm} (bounceable) on mainnet ? [yN]`)
    })

    it('refuses non-bounceable under the mnemonic sender and sends nothing', async () => {
        const mnemonic = Object.create(MnemonicProvider.prototype) as MnemonicProvider
        const { networkProvider, written, sent } = fakeProvider([bounceableForm, '85', 'y'], mnemonic)
        await runTopUp(networkProvider)
        expect(sent).toHaveLength(0)
        expect(written.some((line) => line.includes('cannot send non-bounceable'))).toBe(true)
    })

    it('takes a trimmed yes in any case as non-bounceable, and warns in yellow, one indented line a sentence', async () => {
        const savedNoColor = process.env.NO_COLOR
        const savedForceColor = process.env.FORCE_COLOR
        const runs: [string, boolean][] = [
            ['Y', false],
            ['yes', true],
            [' y ', false],
            ['YES ', true],
        ]
        for (const [answer, colorOn] of runs) {
            if (colorOn) {
                delete process.env.NO_COLOR
                process.env.FORCE_COLOR = '1'
            } else {
                process.env.NO_COLOR = '1'
            }
            const tonConnect = Object.create(TonConnectProvider.prototype) as TonConnectProvider
            const { networkProvider, written, sent } = fakeProvider([bounceableForm, '85', answer, 'y'], tonConnect)
            await runTopUp(networkProvider)
            expect(sent).toHaveLength(1)
            expect(sent[0]?.to.toString()).toBe(nonBounceableForm)
            expect(written).toContain(`Send 85 GRAM to ${nonBounceableForm} (non-bounceable) on mainnet ? [yN]`)
            const warning = written.find((line) => line.includes('Send more than the storage debt')) ?? ''
            const lines = warning.split('\n').filter((line) => line !== '')
            expect(lines).toHaveLength(4)
            for (const line of lines) {
                expect(line.startsWith('    ')).toBe(true)
                expect(line.includes('\u001b[33m') === colorOn).toBe(true)
            }
        }
        if (savedNoColor === undefined) delete process.env.NO_COLOR
        else process.env.NO_COLOR = savedNoColor
        if (savedForceColor === undefined) delete process.env.FORCE_COLOR
        else process.env.FORCE_COLOR = savedForceColor
    })

    it('refuses a raw address for a non-bounceable top-up and sends nothing', async () => {
        const tonConnect = Object.create(TonConnectProvider.prototype) as TonConnectProvider
        const { networkProvider, written, sent } = fakeProvider([rawForm, '85', 'y', 'y'], tonConnect)
        await runTopUp(networkProvider)
        expect(sent).toHaveLength(0)
        expect(written.some((line) => line.includes('Give the friendly address'))).toBe(true)
    })

    it('still takes a raw address for a bounceable top-up', async () => {
        const { networkProvider, sent } = fakeProvider([rawForm, '85', '', 'y'])
        await runTopUp(networkProvider)
        expect(sent).toHaveLength(1)
        expect(sent[0]?.to.toString()).toBe(bounceableForm)
    })

    it('names the network first and in the confirmation, with testnet forms on testnet', async () => {
        const tonConnect = Object.create(TonConnectProvider.prototype) as TonConnectProvider
        const { networkProvider, written, sent } = fakeProvider(
            [Address.parse(bounceableForm).toString({ testOnly: true }), '1', 'y', 'y'],
            tonConnect,
            'testnet',
        )
        await runTopUp(networkProvider)
        expect(written[0]).toBe('Network: testnet')
        const testnetForm = Address.parse(bounceableForm).toString({ testOnly: true, bounceable: false })
        expect(written).toContain(`Send 1 GRAM to ${testnetForm} (non-bounceable) on testnet ? [yN]`)
        expect(written).toContain(`https://testnet.tonviewer.com/${rawForm}`)
        expect(sent).toHaveLength(1)
    })

    it('refuses an address whose testnet flag does not match the network, on both answers', async () => {
        const testnetForm = Address.parse(bounceableForm).toString({ testOnly: true })
        const cases: [string, string, string][] = [
            [testnetForm, 'mainnet', 'y'],
            [testnetForm, 'mainnet', ''],
            [bounceableForm, 'testnet', 'y'],
            [nonBounceableForm, 'testnet', ''],
        ]
        for (const [address, network, answer] of cases) {
            const tonConnect = Object.create(TonConnectProvider.prototype) as TonConnectProvider
            const { networkProvider, written, sent } = fakeProvider([address, '1', answer, 'y'], tonConnect, network)
            await runTopUp(networkProvider)
            expect(sent).toHaveLength(0)
            expect(written.some((line) => line.includes(`but the network is ${network}`))).toBe(true)
        }
    })

    it('takes a raw address on testnet for a bounceable top-up', async () => {
        const { networkProvider, sent } = fakeProvider([rawForm, '1', '', 'y'], undefined, 'testnet')
        await runTopUp(networkProvider)
        expect(sent).toHaveLength(1)
    })

    it('sends nothing when the confirmation is declined', async () => {
        const { networkProvider, sent } = fakeProvider([bounceableForm, '85', '', 'n'])
        await expect(runTopUp(networkProvider)).resolves.toBeUndefined()
        expect(sent).toHaveLength(0)
    })

    it('hands the deeplink wallet a non-bounceable link', async () => {
        const { ui, written } = scriptedUi([nonBounceableForm, '85', 'y', 'y'])
        const provider = await createNetworkProvider(ui, { '--mainnet': true, '--deeplink': true } as Args)
        await runTopUp(provider)
        expect(written).toContain(`Send 85 GRAM to ${nonBounceableForm} (non-bounceable) on mainnet ? [yN]`)
        expect(written.some((line) => line.startsWith(`ton://transfer/${nonBounceableForm}?`))).toBe(true)
        expect(written.some((line) => line.includes(`ton://transfer/${bounceableForm}`))).toBe(false)
        expect(written).toContain(`https://tonviewer.com/${rawForm}`)
    })
})
