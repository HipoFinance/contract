import { compile } from '@ton/blueprint'
import {
    Blockchain,
    BlockchainTransaction,
    createShardAccount,
    internal,
    SandboxContract,
    TreasuryContract,
} from '@ton/sandbox'
import '@ton/test-utils'
import { beginCell, Cell, Dictionary, fromNano, toNano } from '@ton/core'
import { bodyOp, createVset, emptyNewStakeMsg, setConfig, updateFeeConfig } from './helper'
import { config, err, op } from '../wrappers/common'
import {
    ParticipationState,
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { Parent } from '../wrappers/Parent'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'
import { Wallet } from '../wrappers/Wallet'

// Every transaction in a trace whose compute or action phase did not end cleanly. The unstake tests
// below assert this is empty: a chain that runs out of gas halfway does not fail the first hop, it
// fails somewhere in the middle and leaves the staker's tokens in limbo.
function failedTransactions(result: { transactions: BlockchainTransaction[] }): BlockchainTransaction[] {
    return result.transactions.filter((t) => {
        const desc = t.description
        if (desc.type !== 'generic') return false
        const compute = desc.computePhase
        const computeFailed = compute.type === 'vm' && (!compute.success || compute.exitCode !== 0)
        const actionFailed = desc.actionPhase != null && desc.actionPhase.resultCode !== 0
        return computeFailed || actionFailed
    })
}

describe('Min Gas', () => {
    let treasuryCode: Cell
    let parentCode: Cell
    let walletCode: Cell
    let collectionCode: Cell
    let billCode: Cell
    let loanCode: Cell
    let blockchainLibs: Cell
    let mainWalletCode: Cell
    let mainCollectionCode: Cell
    let mainBillCode: Cell
    let mainLoanCode: Cell

    beforeAll(async () => {
        treasuryCode = await compile('Treasury')
        parentCode = await compile('Parent')
        mainWalletCode = await compile('Wallet')
        mainCollectionCode = await compile('Collection')
        mainBillCode = await compile('Bill')
        mainLoanCode = await compile('Loan')
        walletCode = exportLibCode(mainWalletCode)
        collectionCode = exportLibCode(mainCollectionCode)
        billCode = exportLibCode(mainBillCode)
        loanCode = exportLibCode(mainLoanCode)
        blockchainLibs = buildBlockchainLibraries([mainWalletCode, mainCollectionCode, mainBillCode, mainLoanCode])
    })

    let blockchain: Blockchain
    let halter: SandboxContract<TreasuryContract>
    let governor: SandboxContract<TreasuryContract>
    let treasury: SandboxContract<Treasury>
    let parent: SandboxContract<Parent>
    let fees: TreasuryFees

    beforeEach(async () => {
        blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        updateFeeConfig(blockchain)
        halter = await blockchain.treasury('halter')
        governor = await blockchain.treasury('governor')
        treasury = blockchain.openContract(
            Treasury.createFromConfig(
                {
                    totalCoins: toNano('10'), // dead shares
                    totalTokens: toNano('10'), // dead shares
                    totalStaking: 0n,
                    totalUnstaking: 0n,
                    totalBorrowersStake: 0n,
                    totalRequestFees: 0n,
                    deficit: 0n,
                    parent: null,
                    participations: Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue),
                    roundsImbalance: 255n,
                    stopped: false,
                    loanCodes: Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell()).set(
                        0n,
                        loanCode,
                    ),
                    previousRate: 1_000_000_000n,
                    currentRate: 1_000_000_000n,
                    windowDuration: 0n,
                    lastSettledRound: 0n,
                    halter: halter.address,
                    governor: governor.address,
                    proposedGovernor: null,
                    governanceFee: 4096n,
                    minRequestStake: 200000n,
                    borrowerFee: 0n,
                    rewardShare: 1799n,
                    // The seat fee fields are present (fee 0), so every handler that opens loan_config pays
                    // for reading them, as on mainnet after the first setter call. The fee itself stays 0 so
                    // that no take_seat_fee transaction changes the counts these tests assert; the send's own
                    // gas is checked against the declared constants in SeatFee.spec.ts.
                    seatFee: 0n,
                    seatFeeRecipient: governor.address,
                    collectionCodes: Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell()).set(
                        0n,
                        collectionCode,
                    ),
                    billCodes: Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell()).set(
                        0n,
                        billCode,
                    ),
                    oldParents: Dictionary.empty(Dictionary.Keys.BigUint(256), emptyDictionaryValue),
                    midRate: 1_000_000_000n,
                    midRound: 0n,
                },
                treasuryCode,
            ),
        )
        parent = blockchain.openContract(
            Parent.createFromConfig(
                {
                    totalTokens: 0n,
                    treasury: treasury.address,
                    walletCode,
                    content: Cell.EMPTY,
                },
                parentCode,
            ),
        )

        const deployer = await blockchain.treasury('deployer')
        const deployTreasuryResult = await treasury.sendDeploy(deployer.getSender(), { value: '1' })
        const deployParentResult = await parent.sendDeploy(deployer.getSender(), { value: '1' })
        const setParentResult = await treasury.sendSetParent(governor.getSender(), {
            value: '1',
            newParent: parent.address,
        })
        expect(deployTreasuryResult.transactions).toHaveTransaction({
            from: deployer.address,
            to: treasury.address,
            value: toNano('1'),
            body: bodyOp(op.topUp),
            deploy: true,
            success: true,
            outMessagesCount: 0,
        })
        expect(deployTreasuryResult.transactions).toHaveLength(2)
        expect(deployParentResult.transactions).toHaveTransaction({
            from: deployer.address,
            to: parent.address,
            value: toNano('1'),
            body: bodyOp(op.topUp),
            deploy: true,
            success: true,
            outMessagesCount: 0,
        })
        expect(deployParentResult.transactions).toHaveLength(2)
        expect(setParentResult.transactions).toHaveTransaction({
            from: governor.address,
            to: treasury.address,
            value: toNano('1'),
            body: bodyOp(op.setParent),
            success: true,
            outMessagesCount: 1,
        })
        expect(setParentResult.transactions).toHaveLength(3)

        fees = await treasury.getTreasuryFees(0n)

        await treasury.sendWithdrawSurplus(governor.getSender(), { value: '10', destination: governor.address })
        const treasuryBalance = await treasury.getBalance()
        expect(treasuryBalance).toBeGramValue('10')
    })

    // Overwrites the treasury account wholesale: the unstake tests need a specific participation state
    // and a specific balance, and reaching either by sending messages would cost gas the fee tests are
    // trying to measure.
    async function setTreasuryState(state: Parameters<typeof treasuryConfigToCell>[0], balance: bigint) {
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(state),
                balance,
            }),
        )
    }

    it('should require min gas fee in treasury', async () => {
        const staker = await blockchain.treasury('staker')

        const result1 = await treasury.sendDepositCoins(staker.getSender(), { value: fees.depositCoinsFee })
        expect(result1.transactions).toHaveTransaction({
            from: staker.address,
            to: treasury.address,
            value: fees.depositCoinsFee,
            body: bodyOp(op.depositCoins),
            success: false,
            exitCode: err.insufficientFee,
        })
        expect(result1.transactions).toHaveLength(3)

        const result2 = await treasury.sendDepositCoins(staker.getSender(), { value: fees.depositCoinsFee + 1n })
        expect(result2.transactions).toHaveTransaction({
            from: staker.address,
            to: treasury.address,
            value: fees.depositCoinsFee + 1n,
            body: bodyOp(op.depositCoins),
            success: true,
            outMessagesCount: 1,
        })

        const result3 = await treasury.sendMessage(staker.getSender(), {
            value: fees.unstakeAllTokensFee - 1n,
            body: 'w',
        })
        expect(result3.transactions).toHaveTransaction({
            from: staker.address,
            to: treasury.address,
            value: fees.unstakeAllTokensFee - 1n,
            body: bodyOp(0),
            success: false,
            exitCode: err.insufficientFee,
        })
        expect(result3.transactions).toHaveLength(3)

        const result4 = await treasury.sendMessage(staker.getSender(), { value: fees.unstakeAllTokensFee, body: 'w' })
        expect(result4.transactions).toHaveTransaction({
            from: staker.address,
            to: treasury.address,
            value: fees.unstakeAllTokensFee,
            body: bodyOp(0),
            success: true,
            outMessagesCount: 1,
        })

        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since = BigInt(Math.floor(Date.now() / 1000))
        const until = since + electedFor
        const vset = createVset(since, until)
        setConfig(blockchain, config.currentValidators, vset)

        const minStake = toNano('300000')
        const maxPunishment = await treasury.getMaxPunishment(0n)
        const newStakeConfirmation = toNano('1')

        const result5 = await treasury.sendRequestLoanV2(staker.getSender(), {
            value: maxPunishment + fees.requestLoanFee - 1n,
            loanAmount: minStake - maxPunishment + newStakeConfirmation,
            seatFee: 0n,
            maxStake: '0',
            newStakeMsg: emptyNewStakeMsg,
            roundSince: until,
        })
        expect(result5.transactions).toHaveTransaction({
            from: staker.address,
            to: treasury.address,
            value: maxPunishment + fees.requestLoanFee - 1n,
            body: bodyOp(op.requestLoanV2),
            success: false,
            exitCode: err.insufficientFunds,
        })
        expect(result5.transactions).toHaveLength(3)

        const result6 = await treasury.sendRequestLoanV2(staker.getSender(), {
            value: maxPunishment + fees.requestLoanFee,
            loanAmount: minStake - maxPunishment + newStakeConfirmation,
            seatFee: 0n,
            maxStake: '0',
            newStakeMsg: emptyNewStakeMsg,
            roundSince: until,
        })
        expect(result6.transactions).toHaveTransaction({
            from: staker.address,
            to: treasury.address,
            value: maxPunishment + fees.requestLoanFee,
            body: bodyOp(op.requestLoanV2),
            success: true,
            outMessagesCount: 0,
        })
    })

    it('should complete a "d" deposit on exactly the fee with eight rounds owing in a deep dict', async () => {
        // The "d" text comment reaches deposit_coins after every op in the dispatch, and with eight owing
        // rounds in a dict as deep as eight keys make it, that is deposit_coins' worst case. With exactly
        // the fee on top of the deposit, every hop has to complete, the owner's notification included.
        const staker = await blockchain.treasury('staker')
        const deepBase = 1795706632n & ~0x7fn
        const keys = [deepBase, ...[...Array(7).keys()].map((i) => deepBase ^ (1n << BigInt(i)))]
        const state = await treasury.getTreasuryState()
        state.participations = Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue)
        for (const [i, key] of keys.entries()) {
            state.participations.set(key, {
                state: ParticipationState.Validating,
                pendingTake: toNano('1000') + BigInt(i),
            })
        }
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(state),
                balance: await treasury.getBalance(),
            }),
        )

        const coins = toNano('1')
        const result = await treasury.sendMessage(staker.getSender(), {
            value: fees.depositCoinsFee + coins,
            body: 'd',
        })
        expect(failedTransactions(result)).toEqual([])
        const walletAddress = await parent.getWalletAddress(staker.address)
        expect(result.transactions).toHaveTransaction({
            from: parent.address,
            to: walletAddress,
            body: bodyOp(op.tokensMinted),
            success: true,
        })
        expect(result.transactions).toHaveTransaction({
            from: walletAddress,
            to: staker.address,
            body: bodyOp(op.transferNotification),
            success: true,
        })
        const after = await treasury.getTreasuryState()
        expect(after.totalCoins - state.totalCoins).toEqual(coins)
    })

    it('should require min gas fee in wallet', async () => {
        const staker = await blockchain.treasury('staker')
        const walletAddress = await parent.getWalletAddress(staker.address)
        const wallet = blockchain.openContract(Wallet.createFromAddress(walletAddress))
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') })
        const walletFees = await wallet.getWalletFees()

        const result1 = await wallet.sendSendTokens(staker.getSender(), {
            value: toNano('0.002'),
            tokens: '7',
            recipient: halter.address,
            forwardTonAmount: 1n,
        })
        expect(result1.transactions).toHaveTransaction({
            from: staker.address,
            to: wallet.address,
            value: toNano('0.002'),
            body: bodyOp(op.sendTokens),
            success: false,
            exitCode: err.insufficientFee,
        })
        expect(result1.transactions).toHaveLength(3)

        const result2 = await wallet.sendSendTokens(staker.getSender(), {
            value: toNano('0.015'),
            tokens: '7',
            recipient: halter.address,
            forwardTonAmount: 1n,
        })
        expect(result2.transactions).toHaveTransaction({
            from: staker.address,
            to: wallet.address,
            value: toNano('0.015'),
            body: bodyOp(op.sendTokens),
            success: true,
            outMessagesCount: 1,
        })

        const result3 = await wallet.sendUnstakeTokens(staker.getSender(), {
            value: walletFees.unstakeTokensFee - 1n,
            tokens: '1',
        })
        expect(result3.transactions).toHaveTransaction({
            from: staker.address,
            to: wallet.address,
            value: walletFees.unstakeTokensFee - 1n,
            body: bodyOp(op.unstakeTokens),
            success: false,
            exitCode: err.insufficientFee,
        })
        expect(result3.transactions).toHaveLength(3)

        const result4 = await wallet.sendUnstakeTokens(staker.getSender(), {
            value: walletFees.unstakeTokensFee,
            tokens: '1',
        })
        expect(result4.transactions).toHaveTransaction({
            from: staker.address,
            to: wallet.address,
            value: walletFees.unstakeTokensFee,
            body: bodyOp(op.unstakeTokens),
            success: true,
            outMessagesCount: 1,
        })

        const result5 = await wallet.sendUpgradeWallet(staker.getSender(), { value: walletFees.upgradeWalletFee - 1n })
        expect(result5.transactions).toHaveTransaction({
            from: staker.address,
            to: wallet.address,
            value: walletFees.upgradeWalletFee - 1n,
            body: bodyOp(op.upgradeWallet),
            success: false,
            exitCode: err.insufficientFee,
        })
        expect(result5.transactions).toHaveLength(3)

        const result6 = await wallet.sendUpgradeWallet(staker.getSender(), { value: walletFees.upgradeWalletFee })
        expect(result6.transactions).toHaveTransaction({
            from: staker.address,
            to: wallet.address,
            value: walletFees.upgradeWalletFee,
            body: bodyOp(op.upgradeWallet),
            success: true,
            outMessagesCount: 1,
        })
    })

    // The fee the wallet demands is computed from gas constants that are frozen at the values the deployed
    // wallet was compiled with, because raising them would move the Wallet code hash and the repo would
    // stop compiling to the wallet deployed on mainnet. One that falls below what its op consumes carries
    // a gas::<op>_cost twin holding what it really burns; see MaxGas.spec.ts and constants.fc.
    //
    // So this asks the question that pin raises and nothing else answered: with exactly the fee the
    // wallet demands, does the WHOLE unstake chain complete? Not just the first hop, which is what the
    // test above checks. Every transaction in the trace has to succeed, and the surplus that comes back
    // is the headroom the pin is spending.
    it('should complete the whole unstake chain on exactly the fee the wallet demands', async () => {
        const staker = await blockchain.treasury('staker')
        const walletAddress = await parent.getWalletAddress(staker.address)
        const wallet = blockchain.openContract(Wallet.createFromAddress(walletAddress))
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })
        const walletFees = await wallet.getWalletFees()

        const result = await wallet.sendUnstakeTokens(staker.getSender(), {
            value: walletFees.unstakeTokensFee,
            tokens: '5',
        })

        expect(failedTransactions(result)).toHaveLength(0)

        // The chain ends by paying the staker back, which is what says it ran to the end rather than
        // stopping quietly somewhere in the middle.
        expect(result.transactions).toHaveTransaction({
            to: staker.address,
            body: bodyOp(op.withdrawalNotification),
            success: true,
        })

        // And the headroom, printed rather than asserted at an exact figure: what the last message hands
        // back is what the 297 gas of frozen shortfall is being paid out of.
        const returned = result.transactions
            .filter(
                (t) =>
                    t.inMessage?.info.type === 'internal' &&
                    t.address === BigInt('0x' + staker.address.hash.toString('hex')),
            )
            .reduce((sum, t) => sum + (t.inMessage?.info.type === 'internal' ? t.inMessage.info.value.coins : 0n), 0n)
        console.info(
            '    unstake on the exact fee: %s returned to the staker of %s attached',
            returned.toString(),
            walletFees.unstakeTokensFee.toString(),
        )
        expect(returned).toBeGreaterThan(0n)
    })

    // And the same question on the EXPENSIVE path. The run above unstakes while nothing is staked, so
    // it is paid instantly and most of the budgeted forward fees are never spent -- which is exactly
    // the slack the pinned shortfall is drawing on. This one unstakes while a round is staked, so the
    // bill is minted, assigned and burned and the whole budget is actually used.
    it('should complete a deferred unstake on exactly the fee the wallet demands', async () => {
        const staker = await blockchain.treasury('staker')
        const walletAddress = await parent.getWalletAddress(staker.address)
        const wallet = blockchain.openContract(Wallet.createFromAddress(walletAddress))
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })
        const walletFees = await wallet.getWalletFees()

        const roundSince = 1n
        const state = await treasury.getTreasuryState()
        state.participations.set(roundSince, { state: ParticipationState.Staked })
        await setTreasuryState(state, toNano('13'))

        const result = await wallet.sendUnstakeTokens(staker.getSender(), {
            value: walletFees.unstakeTokensFee,
            tokens: '5',
        })

        expect(failedTransactions(result)).toHaveLength(0)

        // The bill is what makes this the expensive path, so its whole life has to appear.
        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.mintBill), success: true })
        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.assignBill), success: true })
    })

    // Both tests above stop after one round. But an unstake bill that burns while the treasury is
    // still illiquid is not paid: burn_tokens mints a NEW bill on the next round that holds bills, as
    // long as the old one brings enough for that, and the staker's purse travels with it, because
    // mint_bill forwards the remaining value and a bill hands its whole balance back when it burns.
    // unstake_tokens_fee budgets exactly one such retry -- the lines marked "second try" -- so the
    // question is what happens on the third round, and the fourth.
    //
    // The purse grows here only because retry_burn_all passes on 0.02 GRAM, far more than the treasury
    // attaches when it burns a round by itself, and the first bill of a round keeps what is left of it.
    // On the treasury's own funding every purse shrinks, the first one too: see 'Postponed bills' below.
    it('should keep funding a postponed unstake round after round on exactly the fee', async () => {
        const staker = await blockchain.treasury('staker')
        const walletAddress = await parent.getWalletAddress(staker.address)
        const wallet = blockchain.openContract(Wallet.createFromAddress(walletAddress))
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })
        const walletFees = await wallet.getWalletFees()

        // 3 GRAM above the 10 GRAM storage reserve, so `available` is 3 against the 5 owed: enough to
        // defer the unstake, and still not enough on each round that comes to burn it.
        const illiquid = toNano('13')
        const rounds = [1n, 2n, 3n, 4n, 5n]

        const staked = await treasury.getTreasuryState()
        for (const roundSince of rounds) {
            staked.participations.set(roundSince, { state: ParticipationState.Staked })
        }
        await setTreasuryState(staked, illiquid)

        const unstake = await wallet.sendUnstakeTokens(staker.getSender(), {
            value: walletFees.unstakeTokensFee,
            tokens: '5',
        })
        expect(failedTransactions(unstake)).toHaveLength(0)
        expect(unstake.transactions).toHaveTransaction({
            to: await treasury.getCollectionAddress(rounds[0]),
            body: bodyOp(op.mintBill),
            success: true,
        })

        const carried: bigint[] = []
        for (const roundSince of rounds.slice(0, -1)) {
            const burning = await treasury.getTreasuryState()
            burning.participations.set(roundSince, { state: ParticipationState.Burning })
            await setTreasuryState(burning, illiquid)

            const burn = await treasury.sendRetryBurnAll(governor.getSender(), {
                value: toNano('0.02'),
                roundSince,
            })
            expect(failedTransactions(burn)).toHaveLength(0)

            const remint = burn.transactions
                .flatMap((t) => t.outMessages.values())
                .find((m) => m.body.beginParse().preloadUint(32) === op.mintBill)
            expect(remint?.info.type).toBe('internal')
            carried.push(remint?.info.type === 'internal' ? remint.info.value.coins : 0n)
        }

        // Four postponements, and the purse the bill carries is bigger every time.
        expect(carried).toHaveLength(4)
        for (let i = 1; i < carried.length; i++) {
            expect(carried[i]).toBeGreaterThan(carried[i - 1])
        }

        // The last round can pay, so the staker finally gets the 5 GRAM and the purse back.
        const last = rounds[rounds.length - 1]
        const burning = await treasury.getTreasuryState()
        burning.participations.set(last, { state: ParticipationState.Burning })
        await setTreasuryState(burning, toNano('20'))
        const payout = await treasury.sendRetryBurnAll(governor.getSender(), {
            value: toNano('0.02'),
            roundSince: last,
        })
        expect(failedTransactions(payout)).toHaveLength(0)
        expect(payout.transactions).toHaveTransaction({
            to: staker.address,
            body: bodyOp(op.withdrawalNotification),
            success: true,
        })

        const paidOut = payout.transactions
            .filter((t) => t.address === BigInt('0x' + staker.address.hash.toString('hex')))
            .reduce((sum, t) => sum + (t.inMessage?.info.type === 'internal' ? t.inMessage.info.value.coins : 0n), 0n)
        console.info(
            '    unstake postponed 4 times on a fee of %s: purse %s -> %s, %s over the 5 GRAM at the end',
            walletFees.unstakeTokensFee.toString(),
            carried[0].toString(),
            carried[carried.length - 1].toString(),
            (paidOut - toNano('5')).toString(),
        )
        expect(paidOut).toBeGreaterThan(toNano('5'))
    })

    // burn_tokens postpones a bill only when the bill can pay for it, and gives the tokens back otherwise. The unstakes
    // here attach exactly the fee the wallet demands, which pays for two burns: one postponement and the end.
    describe('Postponed bills', () => {
        // The live spacing of rounds, and the keys that make the participations dict deepest: each one leaves the
        // path to the first at another bit.
        const firstRound = 1795706632n
        const spacedRounds = [...Array(8).keys()].map((i) => firstRound + BigInt(i) * 65536n)
        const alignedRound = firstRound & ~0x7fn
        const deepRounds = [alignedRound, ...[...Array(7).keys()].map((i) => alignedRound + (1n << BigInt(i)))]

        const illiquid = toNano('13') // 3 GRAM above the storage reserve, against 5 GRAM for each unstake
        const liquid = toNano('60')
        const postponedBillFee = 6595806n // postponed_bill_fee() at the prices of updateFeeConfig
        // Passed on by retry_burn_all, this leaves the collection with no more than the treasury attaches when it burns
        // a round by itself. More would hide a bill that runs dry, because the first bill keeps what is left.
        const burnValue = toNano('0.00358')

        function opOf(tx: BlockchainTransaction): number {
            const body = tx.inMessage?.body.beginParse()
            return body != null && body.remainingBits >= 32 ? body.preloadUint(32) : 0
        }

        // What the treasury itself adds to the new bill: what left with mint_bill, plus what this transaction and the
        // message cost, less what burn_tokens brought in.
        function addedByTreasury(tx: BlockchainTransaction): bigint | undefined {
            const desc = tx.description
            const mint = tx.outMessages.values().find((m) => m.body.beginParse().preloadUint(32) === op.mintBill)
            if (
                mint?.info.type !== 'internal' ||
                tx.inMessage?.info.type !== 'internal' ||
                desc.type !== 'generic' ||
                desc.computePhase.type !== 'vm'
            ) {
                return undefined
            }
            const forwardFees = desc.actionPhase?.totalFwdFees ?? 0n
            return mint.info.value.coins + forwardFees + desc.computePhase.gasFees - tx.inMessage.info.value.coins
        }

        async function unstakeWithMinimumFee(count: number, rounds: bigint[], extra = 0n) {
            const wallets: SandboxContract<Wallet>[] = []
            const stakers: SandboxContract<TreasuryContract>[] = []
            for (let i = 0; i < count; i++) {
                const staker = await blockchain.treasury('postponedStaker' + String(i))
                await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })
                stakers.push(staker)
                const walletAddress = await parent.getWalletAddress(staker.address)
                wallets.push(blockchain.openContract(Wallet.createFromAddress(walletAddress)))
            }
            const state = await treasury.getTreasuryState()
            for (const roundSince of rounds) {
                state.participations.set(roundSince, { state: ParticipationState.Staked })
            }
            await setTreasuryState(state, illiquid)
            for (let i = 0; i < count; i++) {
                const result = await wallets[i].sendUnstakeTokens(stakers[i].getSender(), {
                    value: (await wallets[i].getWalletFees()).unstakeTokensFee + extra,
                    tokens: '5',
                })
                expect(failedTransactions(result)).toHaveLength(0)
            }
            expect((await treasury.getTreasuryState()).totalUnstaking).toEqual(toNano('5') * BigInt(count))
            return wallets
        }

        // Burns the bills of a round with a treasury that holds this balance. retry_burn_all passes its value on, so
        // the burn itself takes nothing from the balance.
        async function burnRound(roundSince: bigint, balance: bigint, collateral = 0n, requestFees = 0n) {
            const state = await treasury.getTreasuryState()
            state.participations.set(roundSince, { state: ParticipationState.Burning })
            state.totalBorrowersStake = collateral
            state.totalRequestFees = requestFees
            await setTreasuryState(state, balance)
            const result = await treasury.sendRetryBurnAll(governor.getSender(), {
                value: burnValue,
                roundSince,
            })
            const count = (code: number) => result.transactions.filter((tx) => opOf(tx) === code).length
            return {
                failed: failedTransactions(result).length,
                postponed: count(op.mintBill),
                givenBack: count(op.rollbackUnstake),
                paid: count(op.tokensBurned),
                deleted: !(await treasury.getTreasuryState()).participations.has(roundSince),
                balance: await treasury.getBalance(),
                added: result.transactions
                    .filter((tx) => opOf(tx) === op.burnTokens)
                    .map(addedByTreasury)
                    .filter((added) => added != null),
            }
        }

        async function expectNothingUnstaking() {
            expect((await treasury.getTreasuryState()).totalUnstaking).toEqual(0n)
        }

        it('should burn on no more coins than the treasury attaches by itself', async () => {
            const burnAllValue = (result: { transactions: BlockchainTransaction[] }) => {
                const info = result.transactions.find((tx) => opOf(tx) === op.burnAll)?.inMessage?.info
                return info?.type === 'internal' ? info.value.coins : 0n
            }
            await unstakeWithMinimumFee(1, spacedRounds)

            const state = await treasury.getTreasuryState()
            state.participations.set(spacedRounds[0], { state: ParticipationState.ReadyToBurn })
            state.participations.set(spacedRounds[1], { state: ParticipationState.Burning })
            await setTreasuryState(state, illiquid)
            const retried = await treasury.sendRetryBurnAll(governor.getSender(), {
                value: burnValue,
                roundSince: spacedRounds[1],
            })
            const released = await treasury.sendRetryBurnReady(governor.getSender(), { value: '0.1' })

            expect(burnAllValue(retried)).toBeGreaterThan(0n)
            expect(burnAllValue(retried)).toBeLessThanOrEqual(burnAllValue(released))
            console.info(
                '    burn_all arrives with %s, and with %s from the treasury itself',
                burnAllValue(retried).toString(),
                burnAllValue(released).toString(),
            )
        })

        async function expectTokensBack(wallets: SandboxContract<Wallet>[]) {
            for (const wallet of wallets) {
                const [tokens, , unstaking] = await wallet.getWalletState()
                expect([tokens, unstaking]).toEqual([toNano('10'), 0n])
            }
            await expectNothingUnstaking()
        }

        for (const [count, name, rounds] of [
            [1, 'live', spacedRounds],
            [4, 'live', spacedRounds],
            [4, 'the deepest', deepRounds],
        ] as const) {
            const unstakes = `${String(count)} minimum-fee unstakes with ${name} keys`

            it(`should postpone once and then pay, ${unstakes}`, async () => {
                await unstakeWithMinimumFee(count, [...rounds])
                const first = await burnRound(rounds[0], illiquid)
                expect(first).toMatchObject({ failed: 0, postponed: count, givenBack: 0, deleted: true })
                expect(first.added).toEqual(Array(count).fill(0n))
                const second = await burnRound(rounds[1], liquid)
                expect(second).toMatchObject({ failed: 0, paid: count, deleted: true })
                await expectNothingUnstaking()
            })

            it(`should postpone once and then give the tokens back, ${unstakes}`, async () => {
                const wallets = await unstakeWithMinimumFee(count, [...rounds])
                expect(await burnRound(rounds[0], illiquid)).toMatchObject({ failed: 0, postponed: count })
                const second = await burnRound(rounds[1], illiquid)
                expect(second).toMatchObject({ failed: 0, postponed: 0, givenBack: count, deleted: true })
                await expectTokensBack(wallets)
            })
        }

        for (const later of ['pay them', 'give their tokens back'] as const) {
            it(`should postpone bills that carry enough seven times on their own coins and then ${later}`, async () => {
                const wallets = await unstakeWithMinimumFee(3, spacedRounds, toNano('0.1'))
                for (const roundSince of spacedRounds.slice(0, -1)) {
                    const burn = await burnRound(roundSince, illiquid)
                    expect(burn).toMatchObject({ failed: 0, postponed: 3, givenBack: 0, deleted: true })
                    expect(burn.added).toEqual([0n, 0n, 0n])
                    expect(burn.balance).toBeGreaterThanOrEqual(illiquid)
                }
                const pay = later === 'pay them'
                const last = await burnRound(spacedRounds[7], pay ? liquid : illiquid)
                expect(last).toMatchObject({ failed: 0, paid: pay ? 3 : 0, givenBack: pay ? 0 : 3, deleted: true })
                if (pay) {
                    await expectNothingUnstaking()
                } else {
                    await expectTokensBack(wallets)
                }
            })
        }

        for (const balance of ['0', '0.0000001', '0.0001', '0.003', '0.0065', '0.0067', '1', '10']) {
            it(`should lose no unstake with ${balance} GRAM in the treasury`, async () => {
                const wallets = await unstakeWithMinimumFee(4, spacedRounds)
                const first = await burnRound(spacedRounds[0], toNano(balance))
                expect(first).toMatchObject({ failed: 0, postponed: 4, givenBack: 0, deleted: true })
                const second = await burnRound(spacedRounds[1], toNano(balance))
                expect(second).toMatchObject({ failed: 0, postponed: 0, givenBack: 4, deleted: true })
                await expectTokensBack(wallets)
            })

            it(`should give the tokens back without a later round and with ${balance} GRAM in the treasury`, async () => {
                const wallets = await unstakeWithMinimumFee(3, [firstRound])
                const burn = await burnRound(firstRound, toNano(balance))
                expect(burn).toMatchObject({ failed: 0, givenBack: 3, deleted: true })
                await expectTokensBack(wallets)
            })
        }

        for (const [name, collateral, requestFees] of [
            ['collateral of the borrowers', toNano('1000'), 0n],
            ['request fees', 0n, toNano('30')],
        ] as const) {
            it(`should take nothing from the ${name}`, async () => {
                await unstakeWithMinimumFee(4, spacedRounds)
                const reserved = collateral + requestFees
                const first = await burnRound(spacedRounds[0], reserved, collateral, requestFees)
                expect(first).toMatchObject({ failed: 0, postponed: 4, deleted: true })
                expect(first.balance).toBeGreaterThanOrEqual(reserved)
                const second = await burnRound(spacedRounds[1], reserved, collateral, requestFees)
                expect(second).toMatchObject({ failed: 0, givenBack: 4, deleted: true })
                expect(second.balance).toBeGreaterThanOrEqual(reserved)
            })
        }

        // The hardest case for the threshold: a bill that brings exactly postponed_bill_fee, minted past eight rounds at
        // the deepest keys with several versions of the collection and bill code, then burned between two other bills,
        // so that it also pays for the burn of the next one. It ends with coins to pay it, with nothing in the
        // treasury, or short of coins past seven later rounds without bills, which is the costliest end because the
        // search is long and the log is written.
        for (const [outcome, versions] of [
            ['paid', 1],
            ['paid', 7],
            ['given back', 1],
            ['given back', 7],
            ['given back past seven rounds', 1],
            ['given back past seven rounds', 5],
        ] as const) {
            it(`should bring a bill with exactly the needed coins to its end, ${outcome}, ${String(versions)} code versions`, async () => {
                const staker = await blockchain.treasury('thresholdStaker')
                await treasury.sendDepositCoins(staker.getSender(), { value: toNano('20') + fees.depositCoinsFee })
                const wallet = blockchain.openContract(
                    Wallet.createFromAddress(await parent.getWalletAddress(staker.address)),
                )
                const lastRound = deepRounds[7]
                const state = await treasury.getTreasuryState()
                for (const roundSince of deepRounds.slice(1)) {
                    state.participations.set(roundSince, { state: ParticipationState.Burning })
                }
                state.participations.set(lastRound, { state: ParticipationState.Staked })
                for (const roundSince of deepRounds.slice(9 - versions)) {
                    state.collectionCodes.set(roundSince, collectionCode)
                    state.billCodes.set(roundSince, billCode)
                }
                await setTreasuryState(state, illiquid)
                // One bill in the last round, and one in the first, which is then deleted: the burn below plays its bill.
                const unstakeOne = async () => {
                    const unstake = await wallet.sendUnstakeTokens(staker.getSender(), {
                        value: toNano('0.1'),
                        tokens: '5',
                    })
                    expect(failedTransactions(unstake)).toHaveLength(0)
                }
                await unstakeOne()
                const withFirst = await treasury.getTreasuryState()
                withFirst.participations.set(deepRounds[0], { state: ParticipationState.Staked })
                await setTreasuryState(withFirst, illiquid)
                await unstakeOne()
                const withoutFirst = await treasury.getTreasuryState()
                withoutFirst.participations.delete(deepRounds[0])
                await setTreasuryState(withoutFirst, illiquid)
                expect(withoutFirst.totalUnstaking).toEqual(toNano('10'))

                const burnTokens = async (value: bigint) => {
                    const body = beginCell()
                        .storeUint(op.burnTokens, 32)
                        .storeUint(0, 64)
                        .storeCoins(toNano('5'))
                        .storeAddress(staker.address)
                        .storeAddress(parent.address)
                        .storeUint(deepRounds[0], 32)
                        .endCell()
                    const from = await treasury.getCollectionAddress(deepRounds[0])
                    const result = await blockchain.sendMessage(internal({ from, to: treasury.address, value, body }))
                    expect(failedTransactions(result)).toHaveLength(0)
                    return result.transactions.map(opOf)
                }
                const postponed = await burnTokens(postponedBillFee)
                expect(postponed).toContain(op.mintBill)
                expect(postponed).not.toContain(op.rollbackUnstake)
                await unstakeOne()

                blockchain.now = Math.floor(Date.now() / 1000) + 30 * 86400
                if (outcome === 'given back past seven rounds') {
                    const later = await treasury.getTreasuryState()
                    later.participations = Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue)
                    for (const distance of [0n, 1n, 2n, 4n, 8n, 16n, 32n, 64n]) {
                        later.participations.set(lastRound + distance, { state: ParticipationState.Burning })
                    }
                    await setTreasuryState(later, illiquid)
                }
                const balance = { paid: liquid, 'given back': 0n, 'given back past seven rounds': illiquid }[outcome]
                const end = await burnRound(lastRound, balance)
                expect(end).toMatchObject({ failed: 0, deleted: true, postponed: 0 })
                expect([end.paid, end.givenBack]).toEqual(outcome === 'paid' ? [3, 0] : [0, 3])
            })
        }

        it('should give the tokens back when a bill brings less than one more postponement needs', async () => {
            const staker = await blockchain.treasury('postponedStaker0')
            const wallets = await unstakeWithMinimumFee(1, spacedRounds)
            const body = beginCell()
                .storeUint(op.burnTokens, 32)
                .storeUint(0, 64)
                .storeCoins(toNano('5'))
                .storeAddress(staker.address)
                .storeAddress(parent.address)
                .storeUint(spacedRounds[0], 32)
                .endCell()
            const from = await treasury.getCollectionAddress(spacedRounds[0])
            const result = await blockchain.sendMessage(
                internal({ from, to: treasury.address, value: postponedBillFee - 1n, body }),
            )
            expect(failedTransactions(result)).toHaveLength(0)
            expect(result.transactions.map(opOf)).toContain(op.rollbackUnstake)
            await expectTokensBack(wallets)
        })
    })

    it('should print average gas usage for stake and unstake', async () => {
        let roundSince = 1n
        const stakerA = await blockchain.treasury('stakerA')

        // stake while a round owes 1 (no bill any more: it mints at once)

        const fakeState1 = await treasury.getTreasuryState()
        fakeState1.participations.set(roundSince, { state: ParticipationState.Staked })
        const fakeData1 = treasuryConfigToCell(fakeState1)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData1,
                balance: await treasury.getBalance(),
            }),
        )

        const beforeSlowStake1 = await stakerA.getBalance()
        const result1 = await treasury.sendDepositCoins(stakerA.getSender(), {
            value: toNano('2'),
            coins: toNano('1'),
            ownershipAssignedAmount: 1n,
        })
        expect(result1.transactions).toHaveLength(5) // mints at once, a round owing or not

        const afterSlowStake1 = await stakerA.getBalance()
        const slowStake1 = -(afterSlowStake1 - beforeSlowStake1 + toNano('1'))

        // stake while a round owes 2

        roundSince = 2n

        const fakeState3 = await treasury.getTreasuryState()
        fakeState3.participations.set(roundSince, { state: ParticipationState.Staked })
        const fakeData3 = treasuryConfigToCell(fakeState3)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData3,
                balance: await treasury.getBalance(),
            }),
        )

        const beforeSlowStake2 = await stakerA.getBalance()
        const result3 = await treasury.sendDepositCoins(stakerA.getSender(), {
            value: toNano('2'),
            coins: toNano('1'),
            ownershipAssignedAmount: 1n,
        })
        expect(result3.transactions).toHaveLength(5)

        const afterSlowStake2 = await stakerA.getBalance()
        const slowStake2 = -(afterSlowStake2 - beforeSlowStake2 + toNano('1'))

        // instant stake 1

        roundSince = 3n
        const stakerB = await blockchain.treasury('stakerB')

        const fakeState5 = await treasury.getTreasuryState()
        // rounds 1 and 2 held no bill, so nothing burns them; they leave the dict as their burn used to
        fakeState5.participations.delete(1n)
        fakeState5.participations.delete(2n)
        fakeState5.participations.set(roundSince, { state: ParticipationState.Staked })
        const fakeData5 = treasuryConfigToCell(fakeState5)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData5,
                balance: toNano('1'),
            }),
        )

        const beforeInstantStake1 = await stakerB.getBalance()
        const result5 = await treasury.sendDepositCoins(stakerB.getSender(), { value: toNano('2'), coins: toNano('1') })
        expect(result5.transactions).toHaveLength(5)

        const afterInstantStake1 = await stakerB.getBalance()
        const instantStake1 = -(afterInstantStake1 - beforeInstantStake1 + toNano('1'))

        // instant stake 2

        const beforeInstantStake2 = await stakerB.getBalance()
        const result6 = await treasury.sendDepositCoins(stakerB.getSender(), { value: toNano('2'), coins: toNano('1') })
        expect(result6.transactions).toHaveLength(5)

        const afterInstantStake2 = await stakerB.getBalance()
        const instantStake2 = -(afterInstantStake2 - beforeInstantStake2 + toNano('1'))

        // slow unstake 1

        const beforeSlowUnstake1 = await stakerA.getBalance()
        const walletAddressA = await parent.getWalletAddress(stakerA.address)
        const walletA = blockchain.openContract(Wallet.createFromAddress(walletAddressA))
        const result7 = await walletA.sendUnstakeTokens(stakerA.getSender(), {
            value: toNano('1'),
            tokens: '1',
            ownershipAssignedAmount: 1n,
        })
        expect(result7.transactions).toHaveLength(7)

        const fakeState7 = await treasury.getTreasuryState()
        fakeState7.participations.set(roundSince, { state: ParticipationState.Burning })
        const fakeData7 = treasuryConfigToCell(fakeState7)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData7,
                balance: toNano('20'),
            }),
        )
        const result8 = await treasury.sendRetryBurnAll(governor.getSender(), { value: toNano('0.02'), roundSince })
        expect(result8.transactions).toHaveLength(10)

        const afterSlowUnstake1 = await stakerA.getBalance()
        const slowUnstake1 = -(afterSlowUnstake1 - beforeSlowUnstake1 - toNano('1'))

        // slow unstake 2

        roundSince = 4n

        const fakeState6 = await treasury.getTreasuryState()
        fakeState6.participations.set(roundSince, { state: ParticipationState.Staked })
        const fakeData6 = treasuryConfigToCell(fakeState6)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData6,
                balance: toNano('1'),
            }),
        )

        const beforeSlowUnstake2 = await stakerA.getBalance()
        const result9 = await walletA.sendUnstakeTokens(stakerA.getSender(), {
            value: toNano('1'),
            tokens: '1',
            ownershipAssignedAmount: 1n,
        })
        expect(result9.transactions).toHaveLength(7)

        const fakeState8 = await treasury.getTreasuryState()
        fakeState8.participations.set(roundSince, { state: ParticipationState.Burning })
        const fakeData8 = treasuryConfigToCell(fakeState8)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData8,
                balance: toNano('20'),
            }),
        )
        const result10 = await treasury.sendRetryBurnAll(governor.getSender(), { value: toNano('0.02'), roundSince })
        expect(result10.transactions).toHaveLength(10)

        const afterSlowUnstake2 = await stakerA.getBalance()
        const slowUnstake2 = -(afterSlowUnstake2 - beforeSlowUnstake2 - toNano('1'))

        // instant unstake 1

        const beforeInstantUnstake1 = await stakerB.getBalance()
        const walletAddressB = await parent.getWalletAddress(stakerB.address)
        const walletB = blockchain.openContract(Wallet.createFromAddress(walletAddressB))
        const result11 = await walletB.sendUnstakeTokens(stakerB.getSender(), {
            value: toNano('1'),
            tokens: '1',
            ownershipAssignedAmount: 1n,
        })
        expect(result11.transactions).toHaveLength(7)

        const afterInstantUnstake1 = await stakerB.getBalance()
        const instantUnstake1 = -(afterInstantUnstake1 - beforeInstantUnstake1 - toNano('1'))

        // instant unstake 2

        const beforeInstantUnstake2 = await stakerB.getBalance()
        const result12 = await walletB.sendUnstakeTokens(stakerB.getSender(), {
            value: toNano('1'),
            tokens: '1',
            ownershipAssignedAmount: 1n,
        })
        expect(result12.transactions).toHaveLength(7)

        const afterInstantUnstake2 = await stakerB.getBalance()
        const instantUnstake2 = -(afterInstantUnstake2 - beforeInstantUnstake2 - toNano('1'))

        console.info(
            [
                'Average gas usage:',
                '   owing-round stake 1: %s',
                '   owing-round stake 2: %s',
                '      instant stake 1: %s',
                '      instant stake 2: %s',
                '       slow unstake 1: %s',
                '       slow unstake 2: %s',
                '    instant unstake 1: %s',
                '    instant unstake 2: %s',
            ].join('\n'),
            fromNano(slowStake1).padEnd(11, '0'),
            fromNano(slowStake2).padEnd(11, '0'),
            fromNano(instantStake1).padEnd(11, '0'),
            fromNano(instantStake2).padEnd(11, '0'),
            fromNano(slowUnstake1).padEnd(11, '0'),
            fromNano(slowUnstake2).padEnd(11, '0'),
            fromNano(instantUnstake1).padEnd(11, '0'),
            fromNano(instantUnstake2).padEnd(11, '0'),
        )
    })
})
