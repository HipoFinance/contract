import { compile } from '@ton/blueprint'
import { Blockchain, EmulationError, SandboxContract, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, beginCell, toNano } from '@ton/core'
import {
    between,
    bodyOp,
    createNewStakeMsg,
    createVset,
    emptyNewStakeMsg,
    getElector,
    logTotalFees,
    accumulateFees,
    setConfig,
    updateFeeConfig,
} from './helper'
import { config, err, op } from '../wrappers/common'
import { Loan } from '../wrappers/Loan'
import {
    Participation,
    ParticipationState,
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
    requestDictionaryValue,
    sortedDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Parent } from '../wrappers/Parent'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'

describe('Loan', () => {
    let electorCode: Cell
    let treasuryCode: Cell
    let parentCode: Cell
    let walletCode: Cell
    let collectionCode: Cell
    let billCode: Cell
    let loanCode: Cell
    let blockchainLibs: Cell

    afterAll(() => {
        logTotalFees()
    })

    beforeAll(async () => {
        electorCode = await compile('elector-test/Elector')
        treasuryCode = await compile('Treasury')
        parentCode = await compile('Parent')
        const mainWalletCode = await compile('Wallet')
        const mainCollectionCode = await compile('Collection')
        const mainBillCode = await compile('Bill')
        const mainLoanCode = await compile('Loan')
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
    let electorAddress: Address
    const deadShares = toNano('10')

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
                    minRequestStake: 300000n,
                    borrowerFee: 0n,
                    // 40%, which is what every bid in this file asked for before the share became the
                    // protocol's. Kept so the settlement figures these tests assert stay the ones they
                    // were written against; the tests that care about the share set it themselves.
                    rewardShare: 26214n,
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

        electorAddress = getElector(blockchain)
    })

    it('should save a loan request', async () => {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
        const until = since + electedFor
        const vset = createVset(since, until)
        setConfig(blockchain, config.currentValidators, vset)

        const borrower = await blockchain.treasury('borrower')
        const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (room for a seat fee of 5 on the top-up) + fee
            roundSince: until,
            loanAmount: '300000',
            seatFee: '5',
            maxStake: '0',
            newStakeMsg: emptyNewStakeMsg,
        })

        expect(result.transactions).toHaveTransaction({
            from: borrower.address,
            to: treasury.address,
            value: toNano('151') + fees.requestLoanFee,
            body: bodyOp(op.requestLoanV2),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveLength(2)

        const treasuryBalance = await treasury.getBalance()
        const treasuryState = await treasury.getTreasuryState()
        expect(treasuryBalance).toBeBetween('161.7', '161.9')
        expect(treasuryState.totalCoins).toBeGramValue(deadShares)
        expect(treasuryState.totalTokens).toBeGramValue(deadShares)
        expect(treasuryState.totalStaking).toBeGramValue('0')
        expect(treasuryState.totalUnstaking).toBeGramValue('0')
        expect(treasuryState.totalBorrowersStake).toBeGramValue('151')

        accumulateFees(result.transactions)
    })

    it('should participate in election', async () => {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000))
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })

        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }) }),
                balance: toNano('1'),
            }),
        )

        const borrower1 = await blockchain.treasury('borrower1')
        const borrower2 = await blockchain.treasury('borrower2')
        const borrower3 = await blockchain.treasury('borrower3')
        const loanAddress1 = await treasury.getLoanAddress(borrower1.address, until1)
        const loanAddress2 = await treasury.getLoanAddress(borrower2.address, until1)
        const loanAddress3 = await treasury.getLoanAddress(borrower3.address, until1)
        const loan1 = blockchain.openContract(Loan.createFromAddress(loanAddress1))
        const loan2 = blockchain.openContract(Loan.createFromAddress(loanAddress2))
        const loan3 = blockchain.openContract(Loan.createFromAddress(loanAddress3))
        const newStakeMsg1 = await createNewStakeMsg(loan1.address, until1)
        const newStakeMsg2 = await createNewStakeMsg(loan2.address, until1)
        const newStakeMsg3 = await createNewStakeMsg(loan3.address, until1)
        await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (room for a seat fee of 5 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '5',
            maxStake: '0',
            newStakeMsg: newStakeMsg1,
        })
        await treasury.sendRequestLoanV2(borrower2.getSender(), {
            value: toNano('161') + fees.requestLoanFee, // 101 (max punishment) + 60 (room for a seat fee of 6 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '6',
            maxStake: '0',
            newStakeMsg: newStakeMsg2,
        })
        await treasury.sendRequestLoanV2(borrower3.getSender(), {
            value: toNano('171') + fees.requestLoanFee, // 101 (max punishment) + 70 (room for a seat fee of 7 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '7',
            maxStake: '0',
            newStakeMsg: newStakeMsg3,
        })

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)
        const result = await treasury.sendParticipateInElection({ roundSince: until1 })

        expect(result.transactions).toHaveTransaction({
            from: undefined,
            to: treasury.address,
            body: bodyOp(op.participateInElection),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            value: between('699999', '700000'),
            body: bodyOp(op.decideLoanRequests),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            value: between('699999', '700000'),
            body: bodyOp(op.processLoanRequests),
            success: true,
            outMessagesCount: 3 + 2,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower1.address,
            value: toNano('151'),
            body: bodyOp(op.requestRejected),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: loan2.address,
            value: between('350161', '350162'),
            body: bodyOp(op.proxyNewStake),
            deploy: true,
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: loan3.address,
            value: between('350171', '350172'),
            body: bodyOp(op.proxyNewStake),
            deploy: true,
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: loan2.address,
            to: electorAddress,
            value: between('350161', '350162'),
            body: bodyOp(op.newStake),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: loan3.address,
            to: electorAddress,
            value: between('350171', '350172'),
            body: bodyOp(op.newStake),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: electorAddress,
            to: loan2.address,
            value: toNano('1'),
            body: bodyOp(op.newStakeOk),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: electorAddress,
            to: loan3.address,
            value: toNano('1'),
            body: bodyOp(op.newStakeOk),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveLength(10)
        expect(result.externals).toHaveLength(2)

        const treasuryBalance = await treasury.getBalance()
        const treasuryState = await treasury.getTreasuryState()
        expect(treasuryBalance).toBeBetween('11', '12')
        expect(treasuryState.totalCoins).toBeGramValue(deadShares + toNano('700000'))
        expect(treasuryState.totalTokens).toBeGramValue(treasuryState.totalCoins)
        expect(treasuryState.totalStaking).toBeGramValue('0')
        expect(treasuryState.totalUnstaking).toBeGramValue('0')
        expect(treasuryState.totalBorrowersStake).toBeGramValue('0')
        expect(treasuryState.totalRequestFees).toEqual(2n * fees.requestLoanFee) // two loans still in flight
        expect(treasuryState.participations.size).toEqual(1)

        accumulateFees(result.transactions)
    })

    it('should not charge the treasury for an external it rejects', async () => {
        // Every external handler runs its throw_unless checks BEFORE accept_message, so a message
        // sent at the wrong moment is discarded in the compute phase: no transaction is committed
        // and nobody pays for it.
        //
        // That is not an incidental property. HipoFinance/poker fires these three at the first
        // second a transition can be legal and retries every minute until the state moves, and in
        // blind mode - when it cannot trust get_treasury_state - it fires all three at every
        // candidate round and lets these guards do the filtering. A service doing that would be
        // unusable if a rejected external cost the treasury anything, and it would be dangerous if
        // one could half-apply. See docs/specs/2026-09-18-poke-service.md.
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
        const until = since + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since, until))

        // An open round whose election window has not opened yet: exactly what a poker aims all
        // three messages at, with none of them yet the right one.
        const state = await treasury.getTreasuryState()
        state.participations.set(until, { state: ParticipationState.Open })
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(state),
                balance: toNano('10'),
            }),
        )

        const balanceBefore = await treasury.getBalance()
        const stateBefore = treasuryConfigToCell(await treasury.getTreasuryState())

        const rejected: [string, () => Promise<unknown>, number][] = [
            // Open, but now() is still short of min(participate_since, round_since).
            [
                'participate_in_election',
                () => treasury.sendParticipateInElection({ roundSince: until }),
                err.tooSoonToParticipate,
            ],
            // Open is neither staked nor validating.
            ['vset_changed', () => treasury.sendVsetChanged({ roundSince: until }), err.vsetNotChangeable],
            // Open is not held.
            [
                'finish_participation',
                () => treasury.sendFinishParticipation({ roundSince: until }),
                err.notReadyToFinishParticipation,
            ],
        ]

        for (const [name, send, exitCode] of rejected) {
            let thrown: unknown
            try {
                await send()
            } catch (e) {
                thrown = e
            }
            // Checked outside the catch, so that "it was accepted" fails as itself rather than
            // being swallowed and reported as a missing exit code.
            expect({ name, exitCode: (thrown as EmulationError | undefined)?.exitCode }).toEqual({ name, exitCode })
        }

        // Not "roughly the same": identical. A rejected external leaves no transaction at all, so
        // the balance has not moved by a nanoGRAM and every stored field is byte for byte what it
        // was - which is what makes retrying one every second free.
        const balanceAfter = await treasury.getBalance()
        const stateAfter = treasuryConfigToCell(await treasury.getTreasuryState())
        expect(balanceAfter).toEqual(balanceBefore)
        expect(stateAfter.hash().toString('hex')).toEqual(stateBefore.hash().toString('hex'))
    })

    it('should handle external participate message only once', async () => {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000))
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })

        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }) }),
                balance: toNano('1'),
            }),
        )

        const borrower1 = await blockchain.treasury('borrower1')
        const borrower2 = await blockchain.treasury('borrower2')
        const borrower3 = await blockchain.treasury('borrower3')
        const loanAddress1 = await treasury.getLoanAddress(borrower1.address, until1)
        const loanAddress2 = await treasury.getLoanAddress(borrower2.address, until1)
        const loanAddress3 = await treasury.getLoanAddress(borrower3.address, until1)
        const loan1 = blockchain.openContract(Loan.createFromAddress(loanAddress1))
        const loan2 = blockchain.openContract(Loan.createFromAddress(loanAddress2))
        const loan3 = blockchain.openContract(Loan.createFromAddress(loanAddress3))
        const newStakeMsg1 = await createNewStakeMsg(loan1.address, until1)
        const newStakeMsg2 = await createNewStakeMsg(loan2.address, until1)
        const newStakeMsg3 = await createNewStakeMsg(loan3.address, until1)
        await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (room for a seat fee of 5 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '5',
            maxStake: '0',
            newStakeMsg: newStakeMsg1,
        })
        await treasury.sendRequestLoanV2(borrower2.getSender(), {
            value: toNano('161') + fees.requestLoanFee, // 101 (max punishment) + 60 (room for a seat fee of 6 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '6',
            maxStake: '0',
            newStakeMsg: newStakeMsg2,
        })
        await treasury.sendRequestLoanV2(borrower3.getSender(), {
            value: toNano('171') + fees.requestLoanFee, // 101 (max punishment) + 70 (room for a seat fee of 7 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '7',
            maxStake: '0',
            newStakeMsg: newStakeMsg3,
        })

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)

        const state = await treasury.getTreasuryState()
        const fakeData = treasuryConfigToCell(state)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData,
                balance: toNano('1'),
            }),
        )

        const result = await treasury.sendParticipateInElection({ roundSince: until1 })
        expect(result.transactions).toHaveTransaction({
            from: undefined,
            to: treasury.address,
            body: bodyOp(op.participateInElection),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveLength(1)

        try {
            await treasury.sendParticipateInElection({ roundSince: until1 })
            throw new Error('failed')
        } catch (e) {
            expect((e as EmulationError).exitCode).toEqual(err.unableToParticipate)
        }

        const treasuryBalance = await treasury.getBalance()
        const treasuryState = await treasury.getTreasuryState()
        expect(treasuryBalance).toBeBetween('0.9', '1')
        expect(treasuryState.totalCoins).toBeGramValue(deadShares + toNano('700000'))
        expect(treasuryState.totalTokens).toBeGramValue(treasuryState.totalCoins)
        expect(treasuryState.totalStaking).toBeGramValue('0')
        expect(treasuryState.totalUnstaking).toBeGramValue('0')
        expect(treasuryState.totalBorrowersStake).toBeGramValue('483')
        expect(treasuryState.participations.size).toEqual(1)

        accumulateFees(result.transactions)
    })

    it('should change vset', async () => {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000))
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })

        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }) }),
                balance: toNano('1'),
            }),
        )

        const borrower1 = await blockchain.treasury('borrower1')
        const borrower2 = await blockchain.treasury('borrower2')
        const borrower3 = await blockchain.treasury('borrower3')
        const loanAddress1 = await treasury.getLoanAddress(borrower1.address, until1)
        const loanAddress2 = await treasury.getLoanAddress(borrower2.address, until1)
        const loanAddress3 = await treasury.getLoanAddress(borrower3.address, until1)
        const loan1 = blockchain.openContract(Loan.createFromAddress(loanAddress1))
        const loan2 = blockchain.openContract(Loan.createFromAddress(loanAddress2))
        const loan3 = blockchain.openContract(Loan.createFromAddress(loanAddress3))
        const newStakeMsg1 = await createNewStakeMsg(loan1.address, until1)
        const newStakeMsg2 = await createNewStakeMsg(loan2.address, until1)
        const newStakeMsg3 = await createNewStakeMsg(loan3.address, until1)
        await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (room for a seat fee of 5 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '5',
            maxStake: '0',
            newStakeMsg: newStakeMsg1,
        })
        await treasury.sendRequestLoanV2(borrower2.getSender(), {
            value: toNano('161') + fees.requestLoanFee, // 101 (max punishment) + 60 (room for a seat fee of 6 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '6',
            maxStake: '0',
            newStakeMsg: newStakeMsg2,
        })
        await treasury.sendRequestLoanV2(borrower3.getSender(), {
            value: toNano('171') + fees.requestLoanFee, // 101 (max punishment) + 70 (room for a seat fee of 7 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '7',
            maxStake: '0',
            newStakeMsg: newStakeMsg3,
        })

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)
        await treasury.sendParticipateInElection({ roundSince: until1 })

        const vset3 = createVset(0n, 1n)
        setConfig(blockchain, config.currentValidators, vset3)
        const result1 = await treasury.sendVsetChanged({ roundSince: until1 })

        expect(result1.transactions).toHaveTransaction({
            from: undefined,
            to: treasury.address,
            body: bodyOp(op.vsetChanged),
            success: true,
            outMessagesCount: 0,
        })
        expect(result1.transactions).toHaveLength(1)

        const vset4 = createVset(1n, 2n)
        setConfig(blockchain, config.currentValidators, vset4)
        const result2 = await treasury.sendVsetChanged({ roundSince: until1 })

        expect(result2.transactions).toHaveTransaction({
            from: undefined,
            to: treasury.address,
            body: bodyOp(op.vsetChanged),
            success: true,
            outMessagesCount: 0,
        })
        expect(result2.transactions).toHaveLength(1)

        const vset5 = createVset(2n, 3n)
        setConfig(blockchain, config.currentValidators, vset5)
        try {
            await treasury.sendVsetChanged({ roundSince: until1 })
            throw new Error('failed')
        } catch (e) {
            expect((e as EmulationError).exitCode).toEqual(err.vsetNotChangeable)
        }

        const treasuryBalance = await treasury.getBalance()
        const treasuryState = await treasury.getTreasuryState()
        expect(treasuryBalance).toBeBetween('11', '12')
        expect(treasuryState.totalCoins).toBeGramValue(deadShares + toNano('700000'))
        expect(treasuryState.totalTokens).toBeGramValue(treasuryState.totalCoins)
        expect(treasuryState.totalStaking).toBeGramValue('0')
        expect(treasuryState.totalUnstaking).toBeGramValue('0')
        expect(treasuryState.totalBorrowersStake).toBeGramValue('0')
        expect(treasuryState.totalRequestFees).toEqual(2n * fees.requestLoanFee) // two loans still in flight

        accumulateFees(result1.transactions)
        accumulateFees(result2.transactions)
    })

    it('should finish participation', async () => {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000))
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })

        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }) }),
                balance: toNano('1'),
            }),
        )

        const borrower1 = await blockchain.treasury('borrower1')
        const borrower2 = await blockchain.treasury('borrower2')
        const borrower3 = await blockchain.treasury('borrower3')
        const loanAddress1 = await treasury.getLoanAddress(borrower1.address, until1)
        const loanAddress2 = await treasury.getLoanAddress(borrower2.address, until1)
        const loanAddress3 = await treasury.getLoanAddress(borrower3.address, until1)
        const loan1 = blockchain.openContract(Loan.createFromAddress(loanAddress1))
        const loan2 = blockchain.openContract(Loan.createFromAddress(loanAddress2))
        const loan3 = blockchain.openContract(Loan.createFromAddress(loanAddress3))
        const newStakeMsg1 = await createNewStakeMsg(loan1.address, until1)
        const newStakeMsg2 = await createNewStakeMsg(loan2.address, until1)
        const newStakeMsg3 = await createNewStakeMsg(loan3.address, until1)
        await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (room for a seat fee of 5 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '5',
            maxStake: '0',
            newStakeMsg: newStakeMsg1,
        })
        await treasury.sendRequestLoanV2(borrower2.getSender(), {
            value: toNano('161') + fees.requestLoanFee, // 101 (max punishment) + 60 (room for a seat fee of 6 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '6',
            maxStake: '0',
            newStakeMsg: newStakeMsg2,
        })
        await treasury.sendRequestLoanV2(borrower3.getSender(), {
            value: toNano('171') + fees.requestLoanFee, // 101 (max punishment) + 70 (room for a seat fee of 7 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '7',
            maxStake: '0',
            newStakeMsg: newStakeMsg3,
        })

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)
        await treasury.sendParticipateInElection({ roundSince: until1 })

        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        credits.set(BigInt('0x' + loan2.address.hash.toString('hex')), toNano('350260'))
        credits.set(BigInt('0x' + loan3.address.hash.toString('hex')), toNano('350270'))
        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }), credits }),
                balance: toNano('350260') + toNano('350270') + toNano('1'),
            }),
        )

        const vset3 = createVset(0n, 1n)
        setConfig(blockchain, config.currentValidators, vset3)
        await treasury.sendVsetChanged({ roundSince: until1 })

        const vset4 = createVset(1n, 2n)
        setConfig(blockchain, config.currentValidators, vset4)
        await treasury.sendVsetChanged({ roundSince: until1 })

        const state = await treasury.getTreasuryState()
        const participation = state.participations.get(until1) ?? {}
        participation.stakeHeldUntil = 0n // set stake_held_until to zero
        state.participations.set(until1, participation)
        const fakeData = treasuryConfigToCell(state)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData,
                balance: toNano('10'),
            }),
        )

        const collectionAddress = await treasury.getCollectionAddress(until1)
        const result = await treasury.sendFinishParticipation({ roundSince: until1 })

        expect(result.transactions).toHaveTransaction({
            from: undefined,
            to: treasury.address,
            body: bodyOp(op.finishParticipation),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            // value: toNano('0.4'),
            body: bodyOp(op.recoverStakes),
            success: true,
            outMessagesCount: 2,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: loan2.address,
            value: between('0.2', '0.3'),
            body: bodyOp(op.proxyRecoverStake),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: loan3.address,
            value: between('0.2', '0.3'),
            body: bodyOp(op.proxyRecoverStake),
            success: true,
            outMessagesCount: 1,
        })
        // the loan code of this release sends recover_stake with what proxy_recover_stake brought, less gas,
        // and keeps its own confirmation coin until the answer
        expect(result.transactions).toHaveTransaction({
            from: loan2.address,
            to: electorAddress,
            value: between('0.2', '0.3'),
            body: bodyOp(op.recoverStake),
            success: true,
            outMessagesCount: 1,
        })
        // the loan code of this release sends recover_stake with what proxy_recover_stake brought, less gas,
        // and keeps its own confirmation coin until the answer
        expect(result.transactions).toHaveTransaction({
            from: loan3.address,
            to: electorAddress,
            value: between('0.2', '0.3'),
            body: bodyOp(op.recoverStake),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: electorAddress,
            to: loan2.address,
            value: between('350260.2', '350260.3'),
            body: bodyOp(op.recoverStakeOk),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: electorAddress,
            to: loan3.address,
            value: between('350270.2', '350270.3'),
            body: bodyOp(op.recoverStakeOk),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: loan2.address,
            to: treasury.address,
            value: between('350261', '350262'),
            body: bodyOp(op.recoverStakeResult),
            success: true,
            // each answer parks; the last one sends settle_parked_loans
            outMessagesCount: (x) => x === 0 || x === 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: loan3.address,
            to: treasury.address,
            value: between('350271', '350272'),
            body: bodyOp(op.recoverStakeResult),
            success: true,
            // each answer parks; the last one sends settle_parked_loans
            outMessagesCount: (x) => x === 0 || x === 1,
        })
        // the batch settles both loans in one message: two loan_result, one take_profit, the burn_all and
        // two log_repayment
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            body: bodyOp(op.settleParkedLoans),
            success: true,
            outMessagesCount: 6,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower2.address,
            // no pool floor is set, so the pool takes its share of the reward (~59.86); the seat fee of 6,
            // which the share-only top-up leaves as it is, stays in the treasury, as no recipient is set
            value: between('194.9', '195'),
            body: bodyOp(op.loanResult),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower3.address,
            value: between('203.8', '204'), // 171 + 100 - ~59.86 - 7 - fees
            body: bodyOp(op.loanResult),
            success: true,
            outMessagesCount: 0,
        })
        // one take_profit for the batch, with the governance fees on the pool's two shares of ~59.86 (~3.74
        // each) and the seat fees (6 and 7), which have no recipient to go to; the remainder of
        // recover_stake_fee stays in the treasury as surplus
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: governor.address,
            value: between('20.48', '20.5'),
            body: bodyOp(op.takeProfit),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: collectionAddress,
            value: between('0', '0.1'),
            body: bodyOp(op.burnAll),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: collectionAddress,
            to: treasury.address,
            value: between('0', '0.1'),
            body: bodyOp(op.lastBillBurned),
            success: true,
            outMessagesCount: 0 + 1,
        })
        expect(result.transactions).toHaveLength(16)
        expect(result.externals).toHaveLength(3)

        const treasuryBalance = await treasury.getBalance()
        const treasuryState = await treasury.getTreasuryState()
        // the pool's two shares of ~59.86, less the 6.25% governance fee, and the surplus: the remainder of
        // recover_stake_fee (the seat fees of 13 went to the governor)
        expect(treasuryBalance).toBeBetween('700122', '700123')
        expect(treasuryState.totalCoins).toBeBetween('700122', '700123')
        expect(treasuryState.totalTokens).toBeGramValue(deadShares + toNano('700000'))
        expect(treasuryState.totalStaking).toBeGramValue('0')
        expect(treasuryState.totalUnstaking).toBeGramValue('0')
        expect(treasuryState.totalBorrowersStake).toBeGramValue('0')
        expect(treasuryState.totalRequestFees).toBeGramValue('0') // released with the requests
        expect(treasuryState.previousRate).toBe(1_000_000_000n)
        // The treasury pays its own gas, so the rate follows the code's gas: with the close ending every request
        // the figure was 1 nanoGRAM under the earlier bundle build's; the loan code of this release relays a
        // slightly different answer value, 8 nanoGRAM lower.
        expect(treasuryState.currentRate).toBe(1_000_160_473n)

        accumulateFees(result.transactions)
    })

    it('should keep the incoming coins when recover_stake_result arrives for a missing participation', async () => {
        // recover_stake_result only settles a loan when both its participation (f?) and the
        // borrower's entry in staked/recovering (e?) are still there. Miss either and reserve_amount
        // / stake_amount stay 0, yet control used to fall through to raw_reserve/take_profit anyway:
        // raw_reserve(0, ...) only protects the pre-message balance, so take_profit forwarded the
        // *entire* incoming value -- unattributable principal, accrued, collateral and reward -- to
        // the governor. Drive recover_stake_result from the loan address the treasury itself derives,
        // for a round_since that was never written into participations, and assert the coins simply
        // stay in the treasury's balance instead of being paid out.
        const borrower = await blockchain.treasury('borrower')
        const roundSince = 0n // never written into participations in this test
        const loanAddress = await treasury.getLoanAddress(borrower.address, roundSince)

        const balanceBefore = await treasury.getBalance()
        const incoming = toNano('5')
        const result = await treasury.sendMessage(blockchain.sender(loanAddress), {
            value: incoming,
            body: beginCell()
                .storeUint(op.recoverStakeResult, 32)
                .storeUint(0, 64)
                .storeBit(true)
                .storeAddress(borrower.address)
                .storeUint(roundSince, 32)
                .endCell(),
        })

        expect(result.transactions).not.toHaveTransaction({ to: governor.address })
        expect(result.transactions).toHaveTransaction({
            from: loanAddress,
            to: treasury.address,
            value: incoming,
            body: bodyOp(op.recoverStakeResult),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveLength(1)

        const balanceAfter = await treasury.getBalance()
        expect(balanceAfter).toBeBetween(balanceBefore + incoming - toNano('0.1'), balanceBefore + incoming)
    })

    it('should keep the incoming coins when recover_stake_result arrives for a borrower missing from the participation', async () => {
        // Same miss path as above, but this time f? succeeds (the round is in participations) and e?
        // is the one that fails: the round holds someone else's entry in `recovering`, not this
        // borrower's. reserve_amount / stake_amount still stay 0 in that case, so the coins must stay
        // put rather than being handed to the governor as take_profit.
        const borrower = await blockchain.treasury('borrower')
        const otherBorrower = await blockchain.treasury('other-borrower')
        const roundSince = 0n

        const state = await treasury.getTreasuryState()
        const recovering = Dictionary.empty(Dictionary.Keys.BigUint(256), requestDictionaryValue)
        recovering.set(BigInt('0x' + otherBorrower.address.hash.toString('hex')), {
            minPayment: 0n,
            borrowerRewardShare: 0n,
            loanAmount: 0n,
            accrueAmount: 0n,
            stakeAmount: 0n,
            requestFee: 0n,
            newStakeMsg: Cell.EMPTY,
        })
        state.participations.set(roundSince, {
            state: ParticipationState.Recovering,
            size: 1n,
            recovering,
        })
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(state),
                balance: toNano('10'),
            }),
        )

        const loanAddress = await treasury.getLoanAddress(borrower.address, roundSince)
        const balanceBefore = await treasury.getBalance()
        const incoming = toNano('5')
        const result = await treasury.sendMessage(blockchain.sender(loanAddress), {
            value: incoming,
            body: beginCell()
                .storeUint(op.recoverStakeResult, 32)
                .storeUint(0, 64)
                .storeBit(true)
                .storeAddress(borrower.address)
                .storeUint(roundSince, 32)
                .endCell(),
        })

        expect(result.transactions).not.toHaveTransaction({ to: governor.address })
        expect(result.transactions).toHaveTransaction({
            from: loanAddress,
            to: treasury.address,
            value: incoming,
            body: bodyOp(op.recoverStakeResult),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveLength(1)

        const balanceAfter = await treasury.getBalance()
        expect(balanceAfter).toBeBetween(balanceBefore + incoming - toNano('0.1'), balanceBefore + incoming)

        // the participation itself is untouched -- f? succeeded, only e? missed
        const finalState = await treasury.getTreasuryState()
        expect(finalState.participations.get(roundSince)?.size).toEqual(1n)
    })

    it('should handle external finish message only once', async () => {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000))
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })

        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }) }),
                balance: toNano('1'),
            }),
        )

        const borrower1 = await blockchain.treasury('borrower1')
        const borrower2 = await blockchain.treasury('borrower2')
        const borrower3 = await blockchain.treasury('borrower3')
        const loanAddress1 = await treasury.getLoanAddress(borrower1.address, until1)
        const loanAddress2 = await treasury.getLoanAddress(borrower2.address, until1)
        const loanAddress3 = await treasury.getLoanAddress(borrower3.address, until1)
        const loan1 = blockchain.openContract(Loan.createFromAddress(loanAddress1))
        const loan2 = blockchain.openContract(Loan.createFromAddress(loanAddress2))
        const loan3 = blockchain.openContract(Loan.createFromAddress(loanAddress3))
        const newStakeMsg1 = await createNewStakeMsg(loan1.address, until1)
        const newStakeMsg2 = await createNewStakeMsg(loan2.address, until1)
        const newStakeMsg3 = await createNewStakeMsg(loan3.address, until1)
        await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (room for a seat fee of 5 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '5',
            maxStake: '0',
            newStakeMsg: newStakeMsg1,
        })
        await treasury.sendRequestLoanV2(borrower2.getSender(), {
            value: toNano('161') + fees.requestLoanFee, // 101 (max punishment) + 60 (room for a seat fee of 6 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '6',
            maxStake: '0',
            newStakeMsg: newStakeMsg2,
        })
        await treasury.sendRequestLoanV2(borrower3.getSender(), {
            value: toNano('171') + fees.requestLoanFee, // 101 (max punishment) + 70 (room for a seat fee of 7 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '7',
            maxStake: '0',
            newStakeMsg: newStakeMsg3,
        })

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)
        await treasury.sendParticipateInElection({ roundSince: until1 })

        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        credits.set(BigInt('0x' + loan2.address.hash.toString('hex')), toNano('350260'))
        credits.set(BigInt('0x' + loan3.address.hash.toString('hex')), toNano('350270'))
        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }), credits }),
                balance: toNano('350260') + toNano('350270') + toNano('1'),
            }),
        )

        const vset3 = createVset(0n, 1n)
        setConfig(blockchain, config.currentValidators, vset3)
        await treasury.sendVsetChanged({ roundSince: until1 })

        const vset4 = createVset(1n, 2n)
        setConfig(blockchain, config.currentValidators, vset4)
        await treasury.sendVsetChanged({ roundSince: until1 })

        const state = await treasury.getTreasuryState()
        const participation = state.participations.get(until1) ?? {}
        participation.stakeHeldUntil = 0n // set stake_held_until to zero
        state.participations.set(until1, participation)
        const fakeData = treasuryConfigToCell(state)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData,
                balance: toNano('0.001'),
            }),
        )

        const result = await treasury.sendFinishParticipation({ roundSince: until1 })
        expect(result.transactions).toHaveTransaction({
            from: undefined,
            to: treasury.address,
            body: bodyOp(op.finishParticipation),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveLength(1)

        // An external message's gas before accept_message is capped by the balance as well as by the
        // 10,000 credit. At the 0.001 GRAM this test starts from, the rejection path no longer fits
        // since the records grew, and it would fail out of gas (-14) instead of with its own code.
        // Mainnet's balance never caps it; the margin under the credit is checked in MaxGas.
        const treasuryContract = await blockchain.getContract(treasury.address)
        treasuryContract.balance += toNano('0.01')

        try {
            await treasury.sendFinishParticipation({ roundSince: until1 })
            throw new Error('failed')
        } catch (e) {
            expect((e as EmulationError).exitCode).toEqual(err.notReadyToFinishParticipation)
        }

        const treasuryBalance = await treasury.getBalance()
        const treasuryState = await treasury.getTreasuryState()
        expect(treasuryBalance).toBeBetween('0', '0.1')
        expect(treasuryState.totalCoins).toBeGramValue(deadShares + toNano('700000'))
        expect(treasuryState.totalTokens).toBeGramValue(deadShares + toNano('700000'))
        expect(treasuryState.totalStaking).toBeGramValue('0')
        expect(treasuryState.totalUnstaking).toBeGramValue('0')
        expect(treasuryState.totalBorrowersStake).toBeGramValue('0')
        expect(treasuryState.totalRequestFees).toEqual(2n * fees.requestLoanFee) // two loans still in flight
        expect(treasuryState.previousRate).toBe(1_000_000_000n)
        expect(treasuryState.currentRate).toBe(1_000_000_000n)

        accumulateFees(result.transactions)
    })

    it('should remove participation when all loan requests are rejected', async () => {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000))
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })

        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: 0n }) }),
                balance: toNano('1'),
            }),
        )

        const borrower1 = await blockchain.treasury('borrower1')
        const borrower2 = await blockchain.treasury('borrower2')
        const borrower3 = await blockchain.treasury('borrower3')
        const loanAddress1 = await treasury.getLoanAddress(borrower1.address, until1)
        const loanAddress2 = await treasury.getLoanAddress(borrower2.address, until1)
        const loanAddress3 = await treasury.getLoanAddress(borrower3.address, until1)
        const loan1 = blockchain.openContract(Loan.createFromAddress(loanAddress1))
        const loan2 = blockchain.openContract(Loan.createFromAddress(loanAddress2))
        const loan3 = blockchain.openContract(Loan.createFromAddress(loanAddress3))
        const newStakeMsg1 = await createNewStakeMsg(loan1.address, until1)
        const newStakeMsg2 = await createNewStakeMsg(loan2.address, until1)
        const newStakeMsg3 = await createNewStakeMsg(loan3.address, until1)
        await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (room for a seat fee of 5 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '5',
            maxStake: '0',
            newStakeMsg: newStakeMsg1,
        })
        await treasury.sendRequestLoanV2(borrower2.getSender(), {
            value: toNano('161') + fees.requestLoanFee, // 101 (max punishment) + 60 (room for a seat fee of 6 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '6',
            maxStake: '0',
            newStakeMsg: newStakeMsg2,
        })
        await treasury.sendRequestLoanV2(borrower3.getSender(), {
            value: toNano('171') + fees.requestLoanFee, // 101 (max punishment) + 70 (room for a seat fee of 7 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '7',
            maxStake: '0',
            newStakeMsg: newStakeMsg3,
        })

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)

        const collectionAddress = await treasury.getCollectionAddress(until1)
        const result = await treasury.sendParticipateInElection({ roundSince: until1 })

        expect(result.transactions).toHaveTransaction({
            from: undefined,
            to: treasury.address,
            body: bodyOp(op.participateInElection),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            value: between('699999', '700000'),
            body: bodyOp(op.decideLoanRequests),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            value: between('699999', '700000'),
            body: bodyOp(op.processLoanRequests),
            success: true,
            outMessagesCount: 3 + 2,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower1.address,
            value: toNano('151'),
            body: bodyOp(op.requestRejected),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: loan2.address,
            value: between('350161', '350162'),
            body: bodyOp(op.proxyNewStake),
            deploy: true,
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: loan3.address,
            value: between('350171', '350172'),
            body: bodyOp(op.proxyNewStake),
            deploy: true,
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: loan2.address,
            to: electorAddress,
            value: between('350161', '350162'),
            body: bodyOp(op.newStake),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: loan3.address,
            to: electorAddress,
            value: between('350171', '350172'),
            body: bodyOp(op.newStake),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: electorAddress,
            to: loan2.address,
            value: between('350161', '350162'),
            body: bodyOp(op.newStakeError),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: electorAddress,
            to: loan3.address,
            value: between('350171', '350172'),
            body: bodyOp(op.newStakeError),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: loan2.address,
            to: treasury.address,
            value: between('350161', '350162'),
            body: bodyOp(op.recoverStakeResult),
            success: true,
            outMessagesCount: (x) => x === 2 + 1 || x === 3 + 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: loan3.address,
            to: treasury.address,
            value: between('350171', '350172'),
            body: bodyOp(op.recoverStakeResult),
            success: true,
            outMessagesCount: (x) => x === 2 + 1 || x === 3 + 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower2.address,
            // 161 - 0.02 - 6: no pool floor is set and there is no reward to share, so the pool takes
            // nothing; the seat fee of 6 is charged on a rejected stake too
            value: between('154.9', '155'),
            body: bodyOp(op.loanResult),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower3.address,
            value: between('163.9', '164'), // 171 - 0.02 - 7
            body: bodyOp(op.loanResult),
            success: true,
            outMessagesCount: 0,
        })
        // the seat fees (6 and 7), which have no recipient, each plus the 0.2878 of
        // recover_stake_fee that this round did not spend. recover_stake_result used to reserve that
        // remainder instead of paying it out,
        // and it only reached the governor later, through withdraw_surplus once the round was gone.
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: governor.address,
            value: between('6.28', '6.29'),
            body: bodyOp(op.takeProfit),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: governor.address,
            value: between('7.28', '7.29'),
            body: bodyOp(op.takeProfit),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: collectionAddress,
            value: between('0', '0.1'),
            body: bodyOp(op.burnAll),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: collectionAddress,
            to: treasury.address,
            value: between('0', '0.1'),
            body: bodyOp(op.lastBillBurned),
            success: true,
            outMessagesCount: 0 + 1,
        })
        expect(result.transactions).toHaveLength(18)
        expect(result.externals).toHaveLength(5)

        const treasuryBalance = await treasury.getBalance()
        const treasuryState = await treasury.getTreasuryState()
        expect(treasuryBalance).toBeBetween('700011.2', '700011.6') // 2 x 0.2878 lower, see above
        expect(treasuryState.totalCoins).toBeBetween('700010', '700011') // the pool took nothing
        expect(treasuryState.totalTokens).toBeGramValue(deadShares + toNano('700000'))
        expect(treasuryState.totalStaking).toBeGramValue('0')
        expect(treasuryState.totalUnstaking).toBeGramValue('0')
        expect(treasuryState.totalBorrowersStake).toBeGramValue('0')
        expect(treasuryState.totalRequestFees).toBeGramValue('0') // released with the requests
        expect(treasuryState.previousRate).toBe(1_000_000_000n)
        expect(treasuryState.currentRate).toBe(1_000_000_000n) // the pool earned nothing
        expect(treasuryState.participations.size).toEqual(0)

        accumulateFees(result.transactions)
    })

    it('should remove participation when there is no funds available to give loans', async () => {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000))
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: 0n }) }),
                balance: toNano('1'),
            }),
        )

        const borrower1 = await blockchain.treasury('borrower1')
        const borrower2 = await blockchain.treasury('borrower2')
        const borrower3 = await blockchain.treasury('borrower3')
        const loanAddress1 = await treasury.getLoanAddress(borrower1.address, until1)
        const loanAddress2 = await treasury.getLoanAddress(borrower2.address, until1)
        const loanAddress3 = await treasury.getLoanAddress(borrower3.address, until1)
        const loan1 = blockchain.openContract(Loan.createFromAddress(loanAddress1))
        const loan2 = blockchain.openContract(Loan.createFromAddress(loanAddress2))
        const loan3 = blockchain.openContract(Loan.createFromAddress(loanAddress3))
        const newStakeMsg1 = await createNewStakeMsg(loan1.address, until1)
        const newStakeMsg2 = await createNewStakeMsg(loan2.address, until1)
        const newStakeMsg3 = await createNewStakeMsg(loan3.address, until1)
        await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (room for a seat fee of 5 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '5',
            maxStake: '0',
            newStakeMsg: newStakeMsg1,
        })
        await treasury.sendRequestLoanV2(borrower2.getSender(), {
            value: toNano('161') + fees.requestLoanFee, // 101 (max punishment) + 60 (room for a seat fee of 6 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '6',
            maxStake: '0',
            newStakeMsg: newStakeMsg2,
        })
        await treasury.sendRequestLoanV2(borrower3.getSender(), {
            value: toNano('171') + fees.requestLoanFee, // 101 (max punishment) + 70 (room for a seat fee of 7 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '7',
            maxStake: '0',
            newStakeMsg: newStakeMsg3,
        })

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)
        const collectionAddress = await treasury.getCollectionAddress(until1)
        const result = await treasury.sendParticipateInElection({ roundSince: until1 })

        expect(result.transactions).toHaveTransaction({
            from: undefined,
            to: treasury.address,
            body: bodyOp(op.participateInElection),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            value: fees.requestLoanFee * 3n,
            body: bodyOp(op.decideLoanRequests),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            value: between(fees.requestLoanFee * 2n, fees.requestLoanFee * 3n),
            body: bodyOp(op.processLoanRequests),
            success: true,
            outMessagesCount: 4,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower1.address,
            value: toNano('151'),
            body: bodyOp(op.requestRejected),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower2.address,
            value: toNano('161'),
            body: bodyOp(op.requestRejected),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower3.address,
            value: toNano('171'),
            body: bodyOp(op.requestRejected),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: collectionAddress,
            body: bodyOp(op.burnAll),
            success: true,
        })
        expect(result.transactions).toHaveTransaction({
            from: collectionAddress,
            to: treasury.address,
            body: bodyOp(op.lastBillBurned),
            success: true,
        })
        expect(result.transactions).toHaveLength(8)

        const treasuryBalance = await treasury.getBalance()
        const treasuryState = await treasury.getTreasuryState()
        expect(treasuryBalance).toBeBetween('12.1', '12.4')
        expect(treasuryState.totalCoins).toBeGramValue(deadShares)
        expect(treasuryState.totalTokens).toBeGramValue(treasuryState.totalCoins)
        expect(treasuryState.totalStaking).toBeGramValue('0')
        expect(treasuryState.totalUnstaking).toBeGramValue('0')
        expect(treasuryState.totalBorrowersStake).toBeGramValue('0')
        expect(treasuryState.totalRequestFees).toBeGramValue('0') // released with the requests
        expect(treasuryState.previousRate).toBe(1_000_000_000n)
        expect(treasuryState.currentRate).toBe(1_000_000_000n)
        expect(treasuryState.participations.size).toEqual(0)

        accumulateFees(result.transactions)
    })

    it('should participate in election with balanced rounds', async () => {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000))
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })

        await treasury.sendSetRoundsImbalance(halter.getSender(), { value: '0.1', newRoundsImbalance: 0n })

        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }) }),
                balance: toNano('1'),
            }),
        )

        const borrower1 = await blockchain.treasury('borrower1')
        const borrower2 = await blockchain.treasury('borrower2')
        const borrower3 = await blockchain.treasury('borrower3')
        const loanAddress1 = await treasury.getLoanAddress(borrower1.address, until1)
        const loanAddress2 = await treasury.getLoanAddress(borrower2.address, until1)
        const loanAddress3 = await treasury.getLoanAddress(borrower3.address, until1)
        const loan1 = blockchain.openContract(Loan.createFromAddress(loanAddress1))
        const loan2 = blockchain.openContract(Loan.createFromAddress(loanAddress2))
        const loan3 = blockchain.openContract(Loan.createFromAddress(loanAddress3))
        const newStakeMsg1 = await createNewStakeMsg(loan1.address, until1)
        const newStakeMsg2 = await createNewStakeMsg(loan2.address, until1)
        const newStakeMsg3 = await createNewStakeMsg(loan3.address, until1)
        await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (room for a seat fee of 5 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '5',
            maxStake: '0',
            newStakeMsg: newStakeMsg1,
        })
        await treasury.sendRequestLoanV2(borrower2.getSender(), {
            value: toNano('161') + fees.requestLoanFee, // 101 (max punishment) + 60 (room for a seat fee of 6 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '6',
            maxStake: '0',
            newStakeMsg: newStakeMsg2,
        })
        await treasury.sendRequestLoanV2(borrower3.getSender(), {
            value: toNano('171') + fees.requestLoanFee, // 101 (max punishment) + 70 (room for a seat fee of 7 on the top-up) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '7',
            maxStake: '0',
            newStakeMsg: newStakeMsg3,
        })

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)
        const result = await treasury.sendParticipateInElection({ roundSince: until1 })

        expect(result.transactions).toHaveTransaction({
            from: undefined,
            to: treasury.address,
            body: bodyOp(op.participateInElection),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            value: between('351000', '352000'),
            body: bodyOp(op.decideLoanRequests),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            value: between('351000', '352000'),
            body: bodyOp(op.processLoanRequests),
            success: true,
            outMessagesCount: 3 + 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower1.address,
            value: toNano('151'),
            body: bodyOp(op.requestRejected),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower2.address,
            value: toNano('161'),
            body: bodyOp(op.requestRejected),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: loan3.address,
            value: between('351000', '352000'),
            body: bodyOp(op.proxyNewStake),
            deploy: true,
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: loan3.address,
            to: electorAddress,
            value: between('351000', '352000'),
            body: bodyOp(op.newStake),
            success: true,
            outMessagesCount: 1,
        })
        expect(result.transactions).toHaveTransaction({
            from: electorAddress,
            to: loan3.address,
            value: toNano('1'),
            body: bodyOp(op.newStakeOk),
            success: true,
            outMessagesCount: 0,
        })
        expect(result.transactions).toHaveLength(8)
        expect(result.externals).toHaveLength(1)

        const treasuryBalance = await treasury.getBalance()
        const treasuryState = await treasury.getTreasuryState()
        expect(treasuryBalance).toBeBetween('348000', '349000')
        expect(treasuryState.totalCoins).toBeGramValue(deadShares + toNano('700000'))
        expect(treasuryState.totalTokens).toBeGramValue(treasuryState.totalCoins)
        expect(treasuryState.totalStaking).toBeGramValue('0')
        expect(treasuryState.totalUnstaking).toBeGramValue('0')
        expect(treasuryState.totalBorrowersStake).toBeGramValue('0')
        expect(treasuryState.totalRequestFees).toEqual(fees.requestLoanFee) // one loan still in flight
        expect(treasuryState.participations.size).toEqual(1)

        accumulateFees(result.transactions)
    })

    it('should handle loan request edge cases', async () => {
        const count = 10n
        const maxValidators = beginCell().storeUint(count, 16).storeUint(count, 16).storeUint(count, 16).endCell()
        setConfig(blockchain, config.validators, maxValidators)

        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

        const sorted = Dictionary.empty(Dictionary.Keys.BigUint(120), sortedDictionaryValue)
        const requests = Dictionary.empty(Dictionary.Keys.BigUint(256), requestDictionaryValue)
        const request = {
            minPayment: toNano('50'),
            borrowerRewardShare: 26214n,
            loanAmount: toNano('300000'),
            accrueAmount: 0n,
            stakeAmount: toNano('1000'),
            requestFee: 0n,
            newStakeMsg: emptyNewStakeMsg,
        }
        for (let i = 0n; i < count; i += 1n) {
            const bucketSingle = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Buffer(0))
            sorted.set(i + 1n, bucketSingle.set(i, Buffer.from([])))
            requests.set(i, request)
        }
        const participation1: Participation = {
            state: ParticipationState.Open,
            size: count,
            sorted,
            requests,
        }

        const state1 = await treasury.getTreasuryState()
        state1.participations.set(until1, participation1)
        state1.participations.set(1n, { totalStaked: toNano('1000000') })
        state1.roundsImbalance = 0n
        state1.totalBorrowersStake = toNano('1000') * count
        const fakeData1 = treasuryConfigToCell(state1)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData1,
                balance: toNano('10') + toNano('1001') * count,
            }),
        )

        const borrower = await blockchain.treasury('borrower')
        const result1 = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano('1151') + fees.requestLoanFee, // 1000 (stake) + 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '60',
            maxStake: '0',
            newStakeMsg: emptyNewStakeMsg,
        })

        // should reject last worst request, and replace it with the new better request
        expect(result1.transactions).toHaveTransaction({
            from: treasury.address,
            value: toNano('1000'),
            body: bodyOp(op.requestRejected),
            success: false, // fake account used is not initialized, and success will be false
            outMessagesCount: 0,
        })
        expect(result1.transactions).toHaveLength(3)

        // should update previous request, at a slightly higher rate, since a revision may not lower it
        const result2 = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano('1') + fees.requestLoanFee, // fee
            roundSince: until1,
            loanAmount: '400000',
            seatFee: '81',
            maxStake: '0',
            newStakeMsg: emptyNewStakeMsg,
        })

        expect(result2.transactions).toHaveLength(2)
        const updated = await treasury.getLoanRequest(until1, borrower.address)
        expect([updated.loanAmount, updated.seatFee]).toEqual([toNano('400000'), toNano('81')])

        accumulateFees(result1.transactions)
        accumulateFees(result2.transactions)
    })

    for (const otherRounds of [7, 8]) {
        const accepted = otherRounds < 8
        it(`should ${accepted ? 'take' : 'refuse'} the first bid of a round when ${String(otherRounds)} other rounds exist`, async () => {
            const times = await treasury.getTimes()
            const electedFor = times.nextRoundSince - times.currentRoundSince
            const since = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
            const until = since + electedFor
            setConfig(blockchain, config.currentValidators, createVset(since, until))

            const state = await treasury.getTreasuryState()
            for (let i = 1n; i <= BigInt(otherRounds); i += 1n) {
                state.participations.set(until - i * electedFor, { state: ParticipationState.Held })
            }
            const treasuryBalance = await treasury.getBalance()
            await blockchain.setShardAccount(
                treasury.address,
                createShardAccount({
                    workchain: 0,
                    address: treasury.address,
                    code: treasuryCode,
                    data: treasuryConfigToCell(state),
                    balance: treasuryBalance,
                }),
            )

            const borrower = await blockchain.treasury('borrower')
            const balanceBefore = await borrower.getBalance()
            const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
                value: toNano('151') + fees.requestLoanFee,
                roundSince: until,
                loanAmount: '300000',
                seatFee: '5',
                maxStake: '0',
                newStakeMsg: emptyNewStakeMsg,
            })

            expect(result.transactions).toHaveTransaction({
                from: borrower.address,
                to: treasury.address,
                body: bodyOp(op.requestLoanV2),
                success: accepted,
                exitCode: accepted ? 0 : err.notAcceptingLoanRequests,
            })
            const after = await treasury.getTreasuryState()
            expect(after.participations.size).toBe(8)
            expect(after.participations.has(until)).toBe(accepted)
            const spent = balanceBefore - (await borrower.getBalance())
            if (accepted) {
                expect(spent).toBeGreaterThan(toNano('151'))
            } else {
                expect(spent).toBeLessThan(toNano('0.1')) // the bid came back, less gas
                expect(await treasury.getBalance()).toEqual(treasuryBalance)
            }
        })
    }

    it('should handle dense election spans', async () => {
        const electedFor = 3600n
        const electionsStartBefore = 1800n
        const electionsEndBefore = 300n
        const stakeHeldFor = 1800n
        const since = BigInt(Math.floor(Date.now() / 1000))
        const until = since + electedFor

        const election = beginCell()
            .storeUint(electedFor, 32)
            .storeUint(electionsStartBefore, 32)
            .storeUint(electionsEndBefore, 32)
            .storeUint(stakeHeldFor, 32)
            .endCell()
        setConfig(blockchain, config.election, election)

        const vset = createVset(since, until)
        setConfig(blockchain, config.currentValidators, vset)

        const times = await treasury.getTimes()
        expect(times.currentRoundSince).toEqual(since)
        expect(times.nextRoundSince).toEqual(until)
        expect(times.nextRoundUntil).toEqual(until + electedFor)
        expect(times.stakeHeldFor).toEqual(stakeHeldFor)
        expect(times.participateSince).toEqual(until - electionsEndBefore - 900n)
        expect(times.participateUntil).toEqual(until - electionsEndBefore - 300n)
    })

    it('should correctly set sort keys', async () => {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
        const until = since + electedFor
        const vset = createVset(since, until)
        setConfig(blockchain, config.currentValidators, vset)

        // Loans this far apart need a wide stake ceiling: a minimum loan of 1,000 GRAM, config 17's factor at
        // its largest (65535.0) and its max_stake at 100,000,000 GRAM make T 65,535,000 GRAM. The bids sign
        // that factor.
        setConfig(
            blockchain,
            17n,
            beginCell()
                .storeCoins(toNano('300000'))
                .storeCoins(toNano('100000000'))
                .storeCoins(toNano('75000000'))
                .storeUint(4294901760, 32)
                .endCell(),
        )
        await treasury.sendSetLoanLimits(governor.getSender(), { value: '1', minLoan: 1000n, maxStakeLimit: 0n })
        const wideStakeMsg = beginCell()
            .storeUint(0, 256)
            .storeUint(0, 32)
            .storeUint(4294901760, 32)
            .storeUint(0, 256)
            .storeRef(beginCell().storeUint(0, 256).storeUint(0, 256))
            .endCell()
        const borrower1 = await blockchain.treasury('borrower1')
        const borrower2 = await blockchain.treasury('borrower2')
        const borrower3 = await blockchain.treasury('borrower3')
        // The key is the seat fee rate: floor(F * 2^48 / L) in the top 40 bits, then 2^80 minus the loan in
        // 2^40 nanoGRAM units (at least 1), so that the smaller loan ranks higher at an equal rate
        // (docs/specs/2026-12-09-seat-fee-auction.md). The reward share is no longer part of it.
        const sortKey = (seatFee: bigint, loan: bigint) => {
            const units = loan >> 40n > 1n ? loan >> 40n : 1n
            return (((seatFee << 48n) / loan) << 80n) + ((1n << 80n) - units)
        }
        await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (room for a seat fee of 5 on the top-up) + fee
            roundSince: until,
            loanAmount: '300000',
            seatFee: '5',
            maxStake: '0',
            newStakeMsg: wideStakeMsg,
        })
        await treasury.sendRequestLoanV2(borrower2.getSender(), {
            value: toNano('102') + fees.requestLoanFee, // 101 (max punishment) + 1 (seat fee) + fee
            roundSince: until,
            loanAmount: '60000000',
            seatFee: '1',
            maxStake: '0',
            newStakeMsg: wideStakeMsg,
        })
        // borrower3 bids one nanoGRAM below the rate cap (F * 2^48 < 2^40 * L) on a loan below 2^41
        // nanoGRAM: the highest rate there is, on the smallest loan unit
        const top = toNano('1000') / 256n - 1n
        // a collateral that lifts loan and stake above config 17's min_stake of 300000
        await treasury.sendRequestLoanV2(borrower3.getSender(), {
            value: toNano('300101') + fees.requestLoanFee, // 101 (max punishment) + ~3.9 (seat fee) + room + fee
            roundSince: until,
            loanAmount: '1000',
            seatFee: top,
            maxStake: '0',
            newStakeMsg: wideStakeMsg,
        })

        const participation = await treasury.getParticipation(until)
        const sorted = participation.sorted ?? Dictionary.empty(Dictionary.Keys.BigUint(120), sortedDictionaryValue)
        const keys = sorted.keys()
        expect(keys).toHaveLength(3)
        expect(keys[0]).toEqual(sortKey(toNano('1'), toNano('60000000')))
        expect(keys[0]).toEqual((4691249n << 80n) + ((1n << 80n) - (toNano('60000000') >> 40n)))
        expect(keys[1]).toEqual(sortKey(toNano('5'), toNano('300000')))
        expect(keys[1]).toEqual((((5n << 48n) / 300000n) << 80n) + ((1n << 80n) - 272n))
        expect(keys[2]).toEqual(sortKey(top, toNano('1000')))
        // within 282 rate steps of the top of the 40-bit rate field, and the loan field at its top
        expect(keys[2] >> 80n).toEqual((1n << 40n) - 282n)
        expect(keys[2] & ((1n << 80n) - 1n)).toEqual((1n << 80n) - 1n)
    })
})

// The loan code of docs/specs/2026-12-16-recovery-retry-and-governance-guards.md, Decision 11, on its own: a
// wallet stands in for the treasury, and the sandbox elector answers.
describe('Loan code', () => {
    let electorCode: Cell
    let loanCode: Cell

    beforeAll(async () => {
        electorCode = await compile('elector-test/Elector')
        loanCode = await compile('Loan')
    })

    let blockchain: Blockchain
    let treasury: SandboxContract<TreasuryContract>
    let borrower: SandboxContract<TreasuryContract>
    let electorAddress: Address
    const roundSince = 1000n

    beforeEach(async () => {
        blockchain = await Blockchain.create()
        updateFeeConfig(blockchain)
        treasury = await blockchain.treasury('treasury')
        borrower = await blockchain.treasury('borrower')
        electorAddress = getElector(blockchain)
        await setElector(null, roundSince)
    })

    // The elector holding `credit` for `loan` (none for null), accepting stakes for `electAt` (0 bounces them).
    async function setElector(credit: { loan: Address; amount: bigint } | null, electAt: bigint) {
        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        if (credit != null) {
            credits.set(BigInt('0x' + credit.loan.hash.toString('hex')), credit.amount)
        }
        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt }), credits }),
                balance: (credit?.amount ?? 0n) + toNano('1'),
            }),
        )
    }

    function openLoan(elector?: Address) {
        return blockchain.openContract(
            Loan.createFromConfig(
                { elector, treasury: treasury.address, borrower: borrower.address, roundSince },
                loanCode,
            ),
        )
    }

    async function proxyNewStake(loan: Address) {
        return beginCell()
            .storeUint(op.proxyNewStake, 32)
            .storeUint(1, 64)
            .storeRef(await createNewStakeMsg(loan, roundSince))
            .endCell()
    }

    // Deploys a loan holding 1 GRAM of its own, as the confirmation coin the elector returns leaves it.
    async function deployWithCoin(loan: SandboxContract<Loan>) {
        await treasury.send({
            to: loan.address,
            value: toNano('1'),
            init: loan.init,
            body: beginCell().storeUint(op.topUp, 32).storeUint(0, 64).endCell(),
        })
    }

    const proxyRecoverStake = beginCell().storeUint(op.proxyRecoverStake, 32).storeUint(777, 64).endCell()

    interface Result {
        value: bigint
        queryId: bigint
        ok: boolean
        electorValue: bigint
    }

    function resultOf(transactions: { inMessage?: { info: { type: string }; body: Cell } | null }[]): Result {
        for (const tx of transactions) {
            const message = tx.inMessage
            if (message?.info.type !== 'internal') continue
            if (!bodyOp(op.recoverStakeResult)(message.body)) continue
            const s = message.body.beginParse()
            s.skip(32)
            const queryId = s.loadUintBig(64)
            const ok = s.loadBit()
            expect(s.loadAddress().equals(borrower.address)).toBe(true)
            expect(s.loadUintBig(32)).toBe(roundSince)
            const electorValue = s.loadCoins()
            s.endParse()
            const info = message.info as unknown as { value: { coins: bigint } }
            return { value: info.value.coins, queryId, ok, electorValue }
        }
        throw new Error('no recover_stake_result')
    }

    function valueOf(tx: { inMessage?: { info: unknown } | null } | undefined): bigint {
        const info = tx?.inMessage?.info as { type?: string; value?: { coins: bigint } } | undefined
        if (info?.type !== 'internal' || info.value == null) throw new Error('not an internal message')
        return info.value.coins
    }

    it('should stake the value of the treasury message less gas, and keep coins it held before', async () => {
        const loan = openLoan()
        // 50 GRAM sent to the address before the loan is deployed
        const sender = await blockchain.treasury('sender')
        await sender.send({ to: loan.address, value: toNano('50'), bounce: false })
        const result = await treasury.send({
            to: loan.address,
            value: toNano('1000'),
            init: loan.init,
            body: await proxyNewStake(loan.address),
        })
        const stake = result.transactions.find(
            (tx) => tx.inMessage?.info.type === 'internal' && bodyOp(op.newStake)(tx.inMessage.body),
        )
        expect(stake?.inMessage?.info.dest?.toString()).toBe(electorAddress.toString())
        expect(valueOf(stake)).toBeBetween('999.9', '1000')
        // the 50 GRAM stay in the loan, with the confirmation coin the elector returned (about 0.98)
        expect(await loan.getBalance()).toBeBetween('50.9', '51')
    })

    it('should send recover_stake with what it got, less gas, and that value as the query id', async () => {
        const loan = openLoan(electorAddress)
        await deployWithCoin(loan)
        const balance = await loan.getBalance()
        const result = await treasury.send({ to: loan.address, value: toNano('0.7'), body: proxyRecoverStake })
        const pull = result.transactions.find(
            (tx) => tx.inMessage?.info.type === 'internal' && bodyOp(op.proxyRecoverStake)(tx.inMessage.body),
        )
        const recover = result.transactions.find(
            (tx) => tx.inMessage?.info.type === 'internal' && bodyOp(op.recoverStake)(tx.inMessage.body),
        )
        const body = recover?.inMessage?.body.beginParse()
        body?.skip(32)
        expect(body?.loadUintBig(64)).toBe(valueOf(pull))
        expect(valueOf(recover)).toBeBetween('0.6', '0.7')
        // no credit: the error answer reports 0, and the loan relays its whole balance, its own coin included
        const answer = resultOf(result.transactions)
        expect(answer.ok).toBe(false)
        expect(answer.queryId).toBe(valueOf(pull))
        expect(answer.electorValue).toBe(0n)
        expect(answer.value).toBeGreaterThan(balance)
        expect(await loan.getBalance()).toBe(0n)
    })

    it('should report the credit less the fees as elector_value, whatever is sent to the loan', async () => {
        const credit = toNano('350000')
        const values: bigint[] = []
        for (const [index, [attached, donation]] of [
            [toNano('0.7'), 0n],
            [toNano('5'), toNano('10000')],
        ].entries()) {
            // a loan of its own for each run
            borrower = await blockchain.treasury('borrower ' + index.toString())
            const loan = openLoan(electorAddress)
            await deployWithCoin(loan)
            if (donation > 0n) {
                const sender = await blockchain.treasury('sender')
                await sender.send({ to: loan.address, value: donation, bounce: false })
            }
            await setElector({ loan: loan.address, amount: credit }, roundSince)
            const result = await treasury.send({ to: loan.address, value: attached, body: proxyRecoverStake })
            const ok = result.transactions.find(
                (tx) => tx.inMessage?.info.type === 'internal' && bodyOp(op.recoverStakeOk)(tx.inMessage.body),
            )
            const answer = resultOf(result.transactions)
            expect(answer.ok).toBe(true)
            // the answer's value less the query id, the value proxy_recover_stake brought
            expect(answer.electorValue).toBe(valueOf(ok) - answer.queryId)
            expect(answer.electorValue).toBeBetween(credit - toNano('0.1'), credit)
            // and the whole balance relayed: the credit, what was attached and sent, less gas
            expect(answer.value).toBeBetween(
                credit + donation + toNano('0.9'),
                credit + donation + toNano('1') + attached,
            )
            expect(await loan.getBalance()).toBe(0n)
            values.push(answer.electorValue)
        }
        // the same for both: a pull's attachment and coins sent to the loan are not in it
        expect(values[0]).toBe(values[1])
    })

    it('should report 0 for a bounced recover_stake and for a new_stake answer', async () => {
        // the stored elector is an address with no account: recover_stake bounces
        const nowhere = new Address(-1, Buffer.alloc(32, 9))
        const lost = openLoan(nowhere)
        await deployWithCoin(lost)
        const bounced = await treasury.send({ to: lost.address, value: toNano('0.7'), body: proxyRecoverStake })
        expect(bounced.transactions).toHaveTransaction({ from: nowhere, to: lost.address, inMessageBounced: true })
        const bounceAnswer = resultOf(bounced.transactions)
        expect(bounceAnswer.ok).toBe(false)
        expect(bounceAnswer.electorValue).toBe(0n)

        // the elector refuses the stake: new_stake_error with the whole stake
        await setElector(null, 0n)
        borrower = await blockchain.treasury('refused borrower')
        const refused = openLoan()
        const staked = await treasury.send({
            to: refused.address,
            value: toNano('1000'),
            init: refused.init,
            body: await proxyNewStake(refused.address),
        })
        expect(staked.transactions).toHaveTransaction({ from: electorAddress, body: bodyOp(op.newStakeError) })
        const refusedAnswer = resultOf(staked.transactions)
        expect(refusedAnswer.ok).toBe(false)
        expect(refusedAnswer.electorValue).toBe(0n)
        expect(refusedAnswer.value).toBeBetween('999', '1000')
    })

    it('should still recover after 100 put-back cycles with no balance of its own left', async () => {
        const loan = openLoan(electorAddress)
        await deployWithCoin(loan)
        const fee = toNano('0.278') // about the treasury's recover_stake_fee
        // each cycle: a pull with the fee, a no-credit answer, and the treasury's put-back, which keeps one fee
        // and sends the rest back as top_up
        for (let cycle = 0; cycle < 100; cycle++) {
            const result = await treasury.send({ to: loan.address, value: fee, body: proxyRecoverStake })
            const answer = resultOf(result.transactions)
            expect(answer.ok).toBe(false)
            const rest = answer.value - (answer.value < fee ? answer.value : fee)
            if (rest > toNano('0.01')) {
                await treasury.send({
                    to: loan.address,
                    value: rest,
                    body: beginCell().storeUint(op.topUp, 32).storeUint(0, 64).endCell(),
                })
            }
        }
        expect(await loan.getBalance()).toBeLessThan(toNano('0.01'))
        const credit = toNano('350000')
        await setElector({ loan: loan.address, amount: credit }, roundSince)
        const result = await treasury.send({ to: loan.address, value: fee, body: proxyRecoverStake })
        const answer = resultOf(result.transactions)
        expect(answer.ok).toBe(true)
        expect(answer.electorValue).toBeBetween(credit - toNano('0.1'), credit)
        expect(answer.value).toBeBetween(credit - toNano('0.1'), credit + fee)
    })
})
