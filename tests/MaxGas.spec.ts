/* eslint-disable @typescript-eslint/no-unnecessary-condition */
import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { compile } from '@ton/blueprint'
import {
    Blockchain,
    BlockchainTransaction,
    EmulationError,
    SandboxContract,
    TreasuryContract,
    createShardAccount,
    internal,
} from '@ton/sandbox'
import '@ton/test-utils'
import { Address, Cell, Dictionary, beginCell, external, toNano } from '@ton/core'
import {
    accumulateFees,
    between,
    bodyOp,
    createNewStakeMsg,
    createVset,
    emptyNewStakeMsg,
    getElector,
    logTotalFees,
    setConfig,
    updateFeeConfig,
} from './helper'
import { config, op } from '../wrappers/common'
import {
    Participation,
    Request,
    ParticipationState,
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
    requestDictionaryValue,
    sortedDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { Parent, parentConfigToCell } from '../wrappers/Parent'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'
import { UnstakeMode, Wallet, walletConfigToCell } from '../wrappers/Wallet'
import { createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Loan } from '../wrappers/Loan'

const count = 100
const gasUsed: Record<string, bigint> = {}

// gasUsed is consumed destructively: the loan keys are inflated by 10% by the last test, and logGas() marks every
// entry it prints with -1n. rawGasUsed keeps the untouched maximums so that the constants can be checked against
// what the ops actually cost. Both maps are only ever written through recordGas().
const rawGasUsed: Record<string, bigint> = {}

const muteLogComputeGas = false

const constantsFile = join('contracts', 'imports', 'constants.fc')

// A constant whose fee function is compiled into wallet.fc cannot be raised without moving the Wallet code cell, and
// then this repo stops compiling to the wallet deployed on mainnet. Those constants stay frozen at the value that
// wallet was built with, and carry a `gas::<op>_cost` twin in constants.fc holding what the op actually burns. This
// test measures against the twin where one exists, so the measurement is checked against the truth rather than
// against a number nobody is allowed to change. See the note above the gas block in constants.fc, and the two tests
// in MinGas.spec.ts that prove the frozen fee still covers the whole unstake chain.
const costSuffix = '_cost'

const loanKeys = [
    'request_loan',
    'participate_in_election',
    'decide_loan_requests',
    'process_loan_requests',
    'proxy_new_stake',
    'vset_changed',
    'finish_participation',
    'recover_stakes',
    'proxy_recover_stake',
    'recover_stake_result',
    'burn_all',
    'last_bill_burned',
    'new_stake',
    'new_stake_error',
    'new_stake_ok',
    'recover_stake',
    'recover_stake_ok',
]

describe('Max Gas', () => {
    let electorCode: Cell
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
    let participations: Dictionary<bigint, Participation>
    let loanCodes: Dictionary<bigint, Cell>
    let collectionCodes: Dictionary<bigint, Cell>
    let billCodes: Dictionary<bigint, Cell>
    let oldParents: Dictionary<bigint, unknown>

    afterAll(() => {
        logTotalFees()

        logComputeGas([
            'send_tokens',
            'receive_tokens',
            'deposit_coins',
            'mint_bill',
            'assign_bill',
            'burn_bill',
            'bill_burned',
            'proxy_tokens_minted',
            'tokens_minted',
            'unstake_tokens',
            'proxy_reserve_tokens',
            'reserve_tokens',
            'burn_tokens',
            'proxy_tokens_burned',
            'tokens_burned',
            'send_unstake_all',
            'proxy_unstake_all',
            'unstake_all',
            'upgrade_wallet',
            'proxy_migrate_wallet',
            'migrate_wallet',
            'proxy_merge_wallet',
            'merge_wallet',
        ])

        logComputeGas(loanKeys)
        logComputeGas(['revise_loan'])

        logUnknownGas()
    })

    beforeAll(async () => {
        electorCode = await compile('elector-test/Elector')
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

        participations = Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue)
            .set(10n, { state: ParticipationState.Burning })
            .set(20n, { state: ParticipationState.Open })
            .set(30n, { state: ParticipationState.Validating })
            .set(40n, { state: ParticipationState.Held })
            .set(50n, { state: ParticipationState.Staked })
            .set(60n, { state: ParticipationState.Recovering })
            .set(70n, { state: ParticipationState.Open })

        loanCodes = Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell())
            .set(10n, loanCode)
            .set(20n, loanCode)
            .set(30n, loanCode)
            .set(40n, loanCode)
            .set(50n, loanCode)

        collectionCodes = Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell())
            .set(10n, collectionCode)
            .set(20n, collectionCode)
            .set(30n, collectionCode)
            .set(40n, collectionCode)
            .set(50n, collectionCode)
            .set(60n, collectionCode)
            .set(70n, collectionCode)

        billCodes = Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell())
            .set(10n, billCode)
            .set(20n, billCode)
            .set(30n, billCode)
            .set(40n, billCode)
            .set(50n, billCode)
            .set(60n, billCode)
            .set(70n, billCode)

        oldParents = Dictionary.empty(Dictionary.Keys.BigUint(256), emptyDictionaryValue)
            .set(10n, beginCell())
            .set(20n, beginCell())
            .set(30n, beginCell())
            .set(40n, beginCell())
            .set(50n, beginCell())
            .set(60n, beginCell())
            .set(70n, beginCell())
    })

    let blockchain: Blockchain
    let halter: SandboxContract<TreasuryContract>
    let governor: SandboxContract<TreasuryContract>
    let treasury: SandboxContract<Treasury>
    let parent: SandboxContract<Parent>
    let fees: TreasuryFees
    let electorAddress: Address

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
                    participations,
                    roundsImbalance: 255n,
                    stopped: false,
                    loanCodes,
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
                    rewardShare: 1799n,
                    // The seat fee fields are present (minimum seat rate 0), so every handler that opens
                    // loan_config pays for reading them, as on mainnet. Since the seat fee auction every bid
                    // offers its own seat fee, so a recovery here sends take_seat_fee to this recipient: one
                    // more out message per loan, the most expensive settlement path.
                    minSeatRate: 0n,
                    seatFeeRecipient: governor.address,
                    collectionCodes,
                    billCodes,
                    oldParents,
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

    it('should find max gas for wallet', async () => {
        // simulated conditions:
        // - larger than usual participations dict
        // - larger than usual staking dict
        // - larger than usual collection_codes
        // - larger than usual bill_codes
        // - larger than usual old_parents

        // deposit

        const staker = await blockchain.treasury('staker')
        const walletAddress1 = await parent.getWalletAddress(staker.address)
        const staking = Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.BigVarUint(4))
            .set(10n, 10n)
            .set(20n, 20n)
            .set(30n, 30n)
            .set(40n, 40n)
            .set(50n, 50n)
            .set(60n, 60n)
            .set(70n, 70n)
        const fakeData = walletConfigToCell({
            owner: staker.address,
            parent: parent.address,
            tokens: 0n,
            staking,
            unstaking: 0n,
        })
        await blockchain.setShardAccount(
            walletAddress1,
            createShardAccount({
                workchain: 0,
                address: walletAddress1,
                code: walletCode,
                data: fakeData,
                balance: 0n,
            }),
        )

        // A deposit always mints at once. With a round distributing it is refused, so no round in this
        // dict is; the gas of a deposit with every round owing is measured in its own test below.
        const result1 = await treasury.sendDepositCoins(staker.getSender(), {
            value: toNano('10') + fees.depositCoinsFee + toNano('0.001'),
            ownershipAssignedAmount: toNano('0.001'),
        })
        expect(result1.transactions).toHaveTransaction({
            from: treasury.address,
            to: parent.address,
            value: between('0', fees.depositCoinsFee + toNano('0.001')),
            body: bodyOp(op.proxyTokensMinted),
            success: true,
            outMessagesCount: 1,
        })
        expect(result1.transactions).not.toHaveTransaction({ body: bodyOp(op.proxySaveCoins) })
        expect(result1.transactions).not.toHaveTransaction({ body: bodyOp(op.mintBill) })
        expect(result1.transactions).not.toHaveTransaction({ success: false })
        expect(result1.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(result1.transactions).not.toHaveTransaction({ actionResultCode: 37 })
        expect(result1.transactions).toHaveLength(5)

        accumulateFees(result1.transactions)
        storeComputeGas('deposit_coins', op.depositCoins, result1.transactions[1])
        storeComputeGas('proxy_tokens_minted', op.proxyTokensMinted, result1.transactions[2])
        storeComputeGas('tokens_minted', op.tokensMinted, result1.transactions[3])

        const result3 = await treasury.sendDepositCoins(staker.getSender(), {
            value: toNano('9') + fees.depositCoinsFee,
        })
        expect(result3.transactions).toHaveTransaction({
            from: treasury.address,
            to: parent.address,
            value: between('0', fees.depositCoinsFee),
            body: bodyOp(op.proxyTokensMinted),
            success: true,
            outMessagesCount: 1,
        })
        expect(result3.transactions).not.toHaveTransaction({ success: false })
        expect(result3.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(result3.transactions).not.toHaveTransaction({ actionResultCode: 37 })
        expect(result3.transactions).toHaveLength(5)

        accumulateFees(result3.transactions)
        storeComputeGas('deposit_coins', op.depositCoins, result3.transactions[1])
        storeComputeGas('proxy_tokens_minted', op.proxyTokensMinted, result3.transactions[2])
        storeComputeGas('tokens_minted', op.tokensMinted, result3.transactions[3])

        // The unstakes below are measured with round 60 gone, as it was when deposits still minted bills
        // into it and its burn removed it. Round 50 stays staked rather than distributing, which the
        // unstake scans treat alike, since a deposit below is refused while a round distributes.
        const depositedState = await treasury.getTreasuryState()
        depositedState.participations.delete(60n)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(depositedState),
                balance: await treasury.getBalance(),
            }),
        )

        // send

        const wallet1 = blockchain.openContract(Wallet.createFromAddress(walletAddress1))
        const walletFees = await wallet1.getWalletFees()
        const someone = await blockchain.treasury('someone')
        const walletAddress2 = await parent.getWalletAddress(someone.address)
        const wallet2 = blockchain.openContract(Wallet.createFromAddress(walletAddress2))
        const forwardPayload = beginCell()
            .storeUint(0, 256)
            .storeUint(0, 56)
            .storeRef(treasuryCode)
            .endCell()
            .beginParse()

        const result4 = await wallet1.sendSendTokens(staker.getSender(), {
            value: walletFees.sendTokensFee + toNano('0.05') + toNano('0.168'), // 0.168 for forwarding payload
            tokens: '1',
            recipient: someone.address,
            customPayload: parentCode,
            forwardTonAmount: '0.05',
            forwardPayload,
        })
        expect(result4.transactions).toHaveTransaction({
            from: wallet1.address,
            to: wallet2.address,
            value: between('0', walletFees.sendTokensFee + toNano('0.05') + toNano('0.168')),
            body: bodyOp(op.receiveTokens),
            success: true,
            outMessagesCount: 2,
        })
        expect(result4.transactions).not.toHaveTransaction({ success: false })
        expect(result4.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(result4.transactions).not.toHaveTransaction({ actionResultCode: 37 })
        expect(result4.transactions).toHaveLength(5)

        accumulateFees(result4.transactions)
        storeComputeGas('send_tokens', op.sendTokens, result4.transactions[1])
        storeComputeGas('receive_tokens', op.receiveTokens, result4.transactions[2])

        const result5 = await wallet2.sendSendTokens(someone.getSender(), {
            value: walletFees.sendTokensFee,
            tokens: '1',
            recipient: staker.address,
        })
        expect(result5.transactions).toHaveTransaction({
            from: wallet2.address,
            to: wallet1.address,
            value: between('0', walletFees.sendTokensFee),
            body: bodyOp(op.receiveTokens),
            success: true,
            outMessagesCount: 1,
        })
        expect(result5.transactions).not.toHaveTransaction({ success: false })
        expect(result5.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(result5.transactions).not.toHaveTransaction({ actionResultCode: 37 })
        expect(result5.transactions).toHaveLength(4)

        accumulateFees(result5.transactions)
        storeComputeGas('send_tokens', op.sendTokens, result5.transactions[1])
        storeComputeGas('receive_tokens', op.receiveTokens, result5.transactions[2])

        // unstake

        const [tokens1] = await wallet1.getWalletState()
        const treasuryState2 = await treasury.getTreasuryState()
        const fakeData2 = treasuryConfigToCell(treasuryState2)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData2,
                balance: toNano('10') + tokens1 + 10n,
            }),
        )
        const result6 = await wallet1.sendUnstakeTokens(staker.getSender(), {
            value: walletFees.unstakeTokensFee + toNano('0.01'),
            tokens: tokens1,
            ownershipAssignedAmount: toNano('0.01'),
        })
        expect(result6.transactions).toHaveTransaction({
            from: parent.address,
            to: wallet1.address,
            value: between(tokens1, tokens1 + walletFees.unstakeTokensFee + toNano('0.01')),
            body: bodyOp(op.tokensBurned),
            success: true,
            outMessagesCount: 1,
        })
        expect(result6.transactions).not.toHaveTransaction({ success: false })
        expect(result6.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(result6.transactions).not.toHaveTransaction({ actionResultCode: 37 })
        expect(result6.transactions).toHaveLength(7)

        accumulateFees(result6.transactions)
        storeComputeGas('unstake_tokens', op.unstakeTokens, result6.transactions[1])
        storeComputeGas('proxy_reserve_tokens', op.proxyReserveTokens, result6.transactions[2])
        storeComputeGas('reserve_tokens', op.reserveTokens, result6.transactions[3])
        storeComputeGas('proxy_tokens_burned', op.proxyTokensBurned, result6.transactions[4])
        storeComputeGas('tokens_burned', op.tokensBurned, result6.transactions[5])

        await treasury.sendDepositCoins(staker.getSender(), { value: tokens1 + fees.depositCoinsFee })
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData2,
                balance: toNano('10') + tokens1 - 10n,
            }),
        )
        const collectionAddress2 = await treasury.getCollectionAddress(30n)
        const result7 = await wallet1.sendUnstakeTokens(staker.getSender(), {
            value: walletFees.unstakeTokensFee + toNano('0.1') + toNano('2'),
            tokens: tokens1,
            ownershipAssignedAmount: toNano('0.1'),
        })
        expect(result7.transactions).toHaveTransaction({
            from: treasury.address,
            to: collectionAddress2,
            value: between('0', walletFees.unstakeTokensFee + toNano('0.1') + toNano('2')),
            body: bodyOp(op.mintBill),
            success: true,
            outMessagesCount: 1,
        })
        expect(result7.transactions).not.toHaveTransaction({ success: false })
        expect(result7.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(result7.transactions).not.toHaveTransaction({ actionResultCode: 37 })
        expect(result7.transactions).toHaveLength(7)

        accumulateFees(result7.transactions)
        storeComputeGas('unstake_tokens', op.unstakeTokens, result7.transactions[1])
        storeComputeGas('proxy_reserve_tokens', op.proxyReserveTokens, result7.transactions[2])
        storeComputeGas('reserve_tokens', op.reserveTokens, result7.transactions[3])
        storeComputeGas('mint_bill', op.mintBill, result7.transactions[4])
        storeComputeGas('assign_bill', op.assignBill, result7.transactions[5])

        const treasuryState3 = await treasury.getTreasuryState()
        treasuryState3.participations.set(30n, { state: ParticipationState.Burning })
        treasuryState3.participations.set(40n, { state: ParticipationState.Burning })
        treasuryState3.participations.set(50n, { state: ParticipationState.Burning })
        treasuryState3.participations.set(60n, { state: ParticipationState.Burning })
        treasuryState3.participations.set(70n, { state: ParticipationState.Recovering })
        const fakeData3 = treasuryConfigToCell(treasuryState3)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData3,
                balance: toNano('10'),
            }),
        )

        const collectionAddress3 = await treasury.getCollectionAddress(70n)
        const result8 = await treasury.sendRetryBurnAll(governor.getSender(), { value: '0.1', roundSince: 30n })
        expect(result8.transactions).toHaveTransaction({
            from: treasury.address,
            to: collectionAddress3,
            value: between('0', walletFees.unstakeTokensFee + toNano('2.2')),
            body: bodyOp(op.mintBill),
            success: true,
            outMessagesCount: 1,
        })
        expect(result8.transactions).not.toHaveTransaction({ success: false })
        expect(result8.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(result8.transactions).not.toHaveTransaction({ actionResultCode: 37 })
        expect(result8.transactions).toHaveLength(9)

        accumulateFees(result8.transactions)
        storeComputeGas('burn_bill', op.burnBill, result8.transactions[3])
        storeComputeGas('bill_burned', op.billBurned, result8.transactions[4])
        storeComputeGas('burn_tokens', op.burnTokens, result8.transactions[6])
        storeComputeGas('mint_bill', op.mintBill, result8.transactions[7])
        storeComputeGas('assign_bill', op.assignBill, result8.transactions[8])

        const treasuryState4 = await treasury.getTreasuryState()
        treasuryState4.participations.set(70n, { state: ParticipationState.Burning })
        const fakeData4 = treasuryConfigToCell(treasuryState4)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData4,
                balance: toNano('10') + tokens1 + 10n,
            }),
        )

        const result9 = await treasury.sendRetryBurnAll(governor.getSender(), { value: '0.1', roundSince: 70n })
        expect(result9.transactions).toHaveTransaction({
            from: parent.address,
            to: wallet1.address,
            value: between(tokens1, tokens1 + walletFees.unstakeTokensFee + toNano('2.2')),
            body: bodyOp(op.tokensBurned),
            success: true,
            outMessagesCount: 1,
        })
        expect(result9.transactions).not.toHaveTransaction({ success: false })
        expect(result9.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(result9.transactions).not.toHaveTransaction({ actionResultCode: 37 })
        expect(result9.transactions).toHaveLength(10)

        accumulateFees(result9.transactions)
        storeComputeGas('burn_bill', op.burnBill, result9.transactions[3])
        storeComputeGas('bill_burned', op.billBurned, result9.transactions[4])
        storeComputeGas('burn_tokens', op.burnTokens, result9.transactions[6])
        storeComputeGas('proxy_tokens_burned', op.proxyTokensBurned, result9.transactions[7])
        storeComputeGas('tokens_burned', op.tokensBurned, result9.transactions[8])

        // unstake all

        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('3') + fees.depositCoinsFee })
        const result10 = await treasury.sendMessage(staker.getSender(), { value: fees.unstakeAllTokensFee, body: 'w' })
        expect(result10.transactions).toHaveTransaction({
            from: parent.address,
            to: wallet1.address,
            value: between('3', toNano('3') + fees.unstakeAllTokensFee),
            body: bodyOp(op.tokensBurned),
            success: true,
            outMessagesCount: 1,
        })
        expect(result10.transactions).not.toHaveTransaction({ success: false })
        expect(result10.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(result10.transactions).not.toHaveTransaction({ actionResultCode: 37 })
        expect(result10.transactions).toHaveLength(10)

        accumulateFees(result10.transactions)
        storeComputeGas('send_unstake_all', op.sendUnstakeAll, result10.transactions[1])
        storeComputeGas('proxy_unstake_all', op.proxyUnstakeAll, result10.transactions[2])
        storeComputeGas('unstake_all', op.unstakeAll, result10.transactions[3])
        storeComputeGas('unstake_tokens', op.unstakeTokens, result10.transactions[4])
        storeComputeGas('proxy_reserve_tokens', op.proxyReserveTokens, result10.transactions[5])
        storeComputeGas('reserve_tokens', op.reserveTokens, result10.transactions[6])
        storeComputeGas('proxy_tokens_burned', op.proxyTokensBurned, result10.transactions[7])
        storeComputeGas('tokens_burned', op.tokensBurned, result10.transactions[8])

        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('2') + fees.depositCoinsFee })
        const result11 = await wallet1.sendMessage(staker.getSender(), { value: '0.2', body: 'W' })
        expect(result11.transactions).toHaveTransaction({
            from: wallet1.address,
            to: wallet1.address,
            value: between('0', '0.2'),
            body: bodyOp(op.unstakeTokens),
            success: true,
            outMessagesCount: 1,
        })
        expect(result11.transactions).not.toHaveTransaction({ success: false })
        expect(result11.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(result11.transactions).not.toHaveTransaction({ actionResultCode: 37 })
        expect(result11.transactions).toHaveLength(8)

        accumulateFees(result11.transactions)
        storeComputeGas('unstake_all', op.unstakeAll, result11.transactions[1])
        storeComputeGas('unstake_tokens', op.unstakeTokens, result11.transactions[2])
        storeComputeGas('proxy_reserve_tokens', op.proxyReserveTokens, result11.transactions[3])
        storeComputeGas('reserve_tokens', op.reserveTokens, result11.transactions[4])
        storeComputeGas('proxy_tokens_burned', op.proxyTokensBurned, result11.transactions[5])
        storeComputeGas('tokens_burned', op.tokensBurned, result11.transactions[6])

        // upgrade wallet

        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('6') + fees.depositCoinsFee })
        const newParentAddress = (await blockchain.treasury('new parent')).address
        await blockchain.setShardAccount(
            newParentAddress,
            createShardAccount({
                workchain: 0,
                address: newParentAddress,
                code: parentCode,
                data: parentConfigToCell({
                    totalTokens: 0n,
                    treasury: treasury.address,
                    walletCode,
                    content: Cell.EMPTY,
                }),
                balance: toNano('0.01'),
            }),
        )
        const newParent = blockchain.openContract(Parent.createFromAddress(newParentAddress))
        const newWalletAddress = await newParent.getWalletAddress(staker.address)
        await treasury.sendSetParent(governor.getSender(), { value: '0.1', newParent: newParent.address })

        const result12 = await wallet1.sendUpgradeWallet(staker.getSender(), {
            value: walletFees.upgradeWalletFee,
        })
        expect(result12.transactions).toHaveTransaction({
            from: newParentAddress,
            to: newWalletAddress,
            value: between('0', walletFees.upgradeWalletFee),
            body: bodyOp(op.mergeWallet),
            success: true,
            outMessagesCount: 1,
        })
        expect(result12.transactions).not.toHaveTransaction({ success: false })
        expect(result12.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(result12.transactions).not.toHaveTransaction({ actionResultCode: 37 })
        expect(result12.transactions).toHaveLength(7)

        accumulateFees(result12.transactions)
        storeComputeGas('upgrade_wallet', op.upgradeWallet, result12.transactions[1])
        storeComputeGas('proxy_migrate_wallet', op.proxyMigrateWallet, result12.transactions[2])
        storeComputeGas('migrate_wallet', op.migrateWallet, result12.transactions[3])
        storeComputeGas('proxy_merge_wallet', op.proxyMergeWallet, result12.transactions[4])
        storeComputeGas('merge_wallet', op.mergeWallet, result12.transactions[5])
    })

    it('should find max gas for deposit_coins with eight rounds owing, by op and by the "d" comment', async () => {
        // The most participations request_loan allows, all owing their reward and none distributing (a
        // deposit is refused then), each with a pending take, so deposit_coins reads every one of them.
        // Two key sets: mainnet-like round_since values one round apart, and a set at the same magnitude
        // whose keys differ in one low bit each, which makes the dict as deep as 8 keys can make it. Each
        // is deposited into both ways: by op, and by the "d" text comment, which reaches deposit_coins
        // only after every op in the dispatch has been compared.
        const base = 1795706632n
        const spaced = [...Array(8).keys()].map((i) => base + BigInt(i) * 65536n)
        const deepBase = base & ~0x7fn
        const deep = [deepBase, ...[...Array(7).keys()].map((i) => deepBase ^ (1n << BigInt(i)))]
        const owing = [
            ParticipationState.Staked,
            ParticipationState.Validating,
            ParticipationState.Held,
            ParticipationState.Recovering,
        ]
        const initial = await treasury.getTreasuryState()
        const balance = await treasury.getBalance()
        for (const [name, keys] of [
            ['spaced', spaced],
            ['deep', deep],
        ] as const) {
            for (const route of ['op', 'comment'] as const) {
                const staker = await blockchain.treasury(`staker-${name}-${route}`)
                const state = { ...initial }
                state.participations = Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue)
                let pending = 0n
                for (const [i, key] of keys.entries()) {
                    const take = toNano('1000') + BigInt(i)
                    pending += take
                    state.participations.set(key, { state: owing[i % owing.length], pendingTake: take })
                }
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
                const pendingNet = pending - (pending * state.governanceFee) / 65535n
                expect(await treasury.getPendingTake()).toEqual({ pendingTake: pendingNet, deciding: false })

                const coins = toNano('10')
                const result =
                    route === 'op'
                        ? await treasury.sendDepositCoins(staker.getSender(), {
                              value: coins + fees.depositCoinsFee,
                              coins,
                          })
                        : await treasury.sendMessage(staker.getSender(), {
                              value: coins + fees.depositCoinsFee,
                              body: 'd',
                          })
                expect(result.transactions).toHaveTransaction({
                    from: treasury.address,
                    to: parent.address,
                    body: bodyOp(op.proxyTokensMinted),
                    success: true,
                    outMessagesCount: 1,
                })
                expect(result.transactions).not.toHaveTransaction({ success: false })
                expect(result.transactions).not.toHaveTransaction({ exitCode: -14 })
                expect(result.transactions).not.toHaveTransaction({ actionResultCode: 37 })
                expect(result.transactions).toHaveLength(5)
                const after = await treasury.getTreasuryState()
                expect(after.totalCoins - state.totalCoins).toEqual(coins)
                expect(after.totalTokens - state.totalTokens).toEqual(
                    (coins * state.totalTokens) / (state.totalCoins + pendingNet),
                )

                accumulateFees(result.transactions)
                storeComputeGas('deposit_coins', op.depositCoins, result.transactions[1])
                storeComputeGas('proxy_tokens_minted', op.proxyTokensMinted, result.transactions[2])
                storeComputeGas('tokens_minted', op.tokensMinted, result.transactions[3])
            }
        }
    })

    it('should find max gas for burn_tokens when no round can absorb a postponed bill', async () => {
        // burn_tokens has a third branch besides paying out and postponing: when available_ton is
        // short and no later round still holds bills, it rolls the unstake back instead. That path
        // was unmeasured, so cover it here without disturbing the wallet scenario above.

        const staker = await blockchain.treasury('rollbackStaker')

        // The shared beforeEach seeds several example rounds (10n..70n), some of which still hold
        // bills. Clear them first so the deposit below mints tokens immediately instead of queuing
        // behind one of those rounds, matching the plain setup this scenario is modeled on.
        const clearedState = await treasury.getTreasuryState()
        clearedState.participations = Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(clearedState),
                balance: await treasury.getBalance(),
            }),
        )

        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })
        const walletAddress = await parent.getWalletAddress(staker.address)
        const wallet = blockchain.openContract(Wallet.createFromAddress(walletAddress))
        const walletFees = await wallet.getWalletFees()

        const round1 = 200n // the only round, so nothing later can absorb a postponed bill

        const activeState = await treasury.getTreasuryState()
        activeState.participations.set(round1, { state: ParticipationState.Staked })
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(activeState),
                balance: toNano('10') + toNano('10'),
            }),
        )

        const round1Collection = await treasury.getCollectionAddress(round1)

        const resultUnstake = await wallet.sendUnstakeTokens(staker.getSender(), {
            value: walletFees.unstakeTokensFee + toNano('0.1'),
            tokens: '7',
            mode: UnstakeMode.Best,
        })
        expect(resultUnstake.transactions).toHaveTransaction({
            from: treasury.address,
            to: round1Collection,
            body: bodyOp(op.mintBill),
            success: true,
        })
        expect(resultUnstake.transactions).not.toHaveTransaction({ success: false })
        expect(resultUnstake.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(resultUnstake.transactions).not.toHaveTransaction({ actionResultCode: 37 })

        // Flip the only round to burning and starve the treasury, so the burn can neither pay out
        // nor find a later round still holding bills.
        const burningState = await treasury.getTreasuryState()
        burningState.participations.set(round1, { state: ParticipationState.Burning })
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(burningState),
                balance: toNano('10') + toNano('3'), // available 3 GRAM < 7 coins owed
            }),
        )

        const resultBurn = await treasury.sendRetryBurnAll(governor.getSender(), { value: '0.1', roundSince: round1 })
        expect(resultBurn.transactions).toHaveTransaction({
            from: treasury.address,
            to: parent.address,
            body: bodyOp(op.proxyRollbackUnstake),
            success: true,
        })
        expect(resultBurn.transactions).toHaveTransaction({
            from: parent.address,
            to: wallet.address,
            body: bodyOp(op.rollbackUnstake),
            success: true,
        })
        expect(resultBurn.transactions).not.toHaveTransaction({ success: false })
        expect(resultBurn.transactions).not.toHaveTransaction({ exitCode: -14 })
        expect(resultBurn.transactions).not.toHaveTransaction({ actionResultCode: 37 })
        expect(resultBurn.transactions).toHaveLength(10)

        accumulateFees(resultBurn.transactions)
        storeComputeGas('burn_tokens', op.burnTokens, resultBurn.transactions[6])
    })

    // The costliest burn_tokens: the round of the bill is already deleted, eight later rounds have the deepest keys, and
    // the collection and bill code have five versions. Only the last round may hold bills, so the search visits them all.
    for (const holdsBills of [true, false]) {
        const outcome = holdsBills ? 'postpones a bill' : 'gives the tokens back'
        it(`should find max gas for burn_tokens that ${outcome} past eight rounds in a deep dict`, async () => {
            const staker = await blockchain.treasury('deepStaker')
            const roundSince = 1795706632n & ~0xffn
            const laterRounds = [...Array(8).keys()].map((bit) => roundSince + (1n << BigInt(bit)))

            const state = await treasury.getTreasuryState()
            state.participations = Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue)
            for (const later of laterRounds) {
                state.participations.set(later, { state: ParticipationState.Burning })
            }
            if (holdsBills) {
                state.participations.set(laterRounds[7], { state: ParticipationState.Staked })
            }
            state.collectionCodes = Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell())
            state.collectionCodes.set(0n, collectionCode)
            state.billCodes = Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell())
            state.billCodes.set(0n, billCode)
            for (const later of laterRounds.slice(4)) {
                state.collectionCodes.set(later, collectionCode)
                state.billCodes.set(later, billCode)
            }
            expect(state.collectionCodes.size).toBe(5)
            state.totalUnstaking = toNano('7')
            await blockchain.setShardAccount(
                treasury.address,
                createShardAccount({
                    workchain: 0,
                    address: treasury.address,
                    code: treasuryCode,
                    data: treasuryConfigToCell(state),
                    balance: toNano('10') + state.totalBorrowersStake + state.totalRequestFees,
                }),
            )

            const collection = await treasury.getCollectionAddress(roundSince)
            const body = beginCell()
                .storeUint(op.burnTokens, 32)
                .storeUint(0, 64)
                .storeCoins(toNano('7'))
                .storeAddress(staker.address)
                .storeAddress(parent.address)
                .storeUint(roundSince, 32)
                .endCell()
            const result = await blockchain.sendMessage(
                internal({ from: collection, to: treasury.address, value: toNano('0.1'), body }),
            )
            expect(result.transactions).toHaveTransaction({
                from: treasury.address,
                to: holdsBills ? await treasury.getCollectionAddress(laterRounds[7]) : parent.address,
                body: bodyOp(holdsBills ? op.mintBill : op.proxyRollbackUnstake),
            })
            console.info(`burn_tokens that ${outcome}, deep dict:`, extractUsedGas(result.transactions[0]))
            storeComputeGas('burn_tokens', op.burnTokens, result.transactions[0])
        })
    }

    it('should handle a single loan request to log compute gas', async () => {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), {
            value: toNano('300000') + fees.depositCoinsFee + toNano('0.1'),
        })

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

        const borrower = await blockchain.treasury('borrower')
        const loanAddress = await treasury.getLoanAddress(borrower.address, until1)
        const loan = blockchain.openContract(Loan.createFromAddress(loanAddress))
        const newStakeMsg = await createNewStakeMsg(loan.address, until1)
        const result1 = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano('1151') + fees.requestLoanFee, // 1000 (stake) + 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '60',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg,
        })

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)
        const result2 = await treasury.sendParticipateInElection({ roundSince: until1 })

        expect(result2.transactions).toHaveTransaction({
            from: treasury.address,
            to: loan.address,
            value: between('301151', '301152'),
            body: bodyOp(op.proxyNewStake),
            deploy: true,
            success: true,
            outMessagesCount: 1,
        })

        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        credits.set(BigInt('0x' + loan.address.hash.toString('hex')), toNano('350260'))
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
        const result3 = await treasury.sendVsetChanged({ roundSince: until1 })

        expect(result3.transactions).toHaveLength(1)

        const vset4 = createVset(1n, 2n)
        setConfig(blockchain, config.currentValidators, vset4)
        const result4 = await treasury.sendVsetChanged({ roundSince: until1 })

        expect(result4.transactions).toHaveLength(1)

        const state1 = await treasury.getTreasuryState()
        const participation1 = state1.participations.get(until1) ?? {}
        participation1.stakeHeldUntil = 0n // set stake_held_until to zero
        state1.participations.set(until1, participation1)
        // clear rounds still owing a reward so the ordering barrier lets round `until1` burn,
        // and the scan walks the entire dict, which is the worst case for gas
        state1.participations.set(30n, { state: ParticipationState.Burning })
        state1.participations.set(40n, { state: ParticipationState.Burning })
        state1.participations.set(50n, { state: ParticipationState.Burning })
        state1.participations.set(60n, { state: ParticipationState.Burning })
        const fakeData1 = treasuryConfigToCell(state1)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData1,
                balance: toNano('10'),
            }),
        )
        const result5 = await treasury.sendFinishParticipation({ roundSince: until1 })

        expect(result5.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.lastBillBurned),
            success: true,
            outMessagesCount: 1,
        })
        // one more than before the seat fee auction: the take_seat_fee of the bid's seat fee
        expect(result5.transactions).toHaveTransaction({ body: bodyOp(op.takeSeatFee), success: true })
        // and one more since the batch settlement: the answer parks, and settle_parked_loans settles it
        expect(result5.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.recoverStakeResult),
            success: true,
            outMessagesCount: 1,
        })
        expect(result5.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            body: bodyOp(op.settleParkedLoans),
            success: true,
        })
        expect(result5.transactions).toHaveLength(12)
        expect(result5.externals).toHaveLength(2)

        const state2 = await treasury.getTreasuryState()
        const participation2 = state2.participations.get(60n) ?? {}
        participation2.state = ParticipationState.Burning
        state2.participations.set(60n, participation2)
        state2.participations.set(until1 - 10n, { state: ParticipationState.Validating })
        state2.participations.set(until1 - 20n, { state: ParticipationState.Open })
        const fakeData2 = treasuryConfigToCell(state2)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData2,
                balance: toNano('10'),
            }),
        )
        const result6 = await treasury.sendRetryBurnAll(governor.getSender(), { value: toNano('0.1'), roundSince: 60n })

        accumulateFees(result1.transactions)
        accumulateFees(result2.transactions)
        accumulateFees(result3.transactions)
        accumulateFees(result4.transactions)
        accumulateFees(result5.transactions)
        storeComputeGas('request_loan', op.requestLoanV2, result1.transactions[1])
        storeComputeGas('participate_in_election', op.participateInElection, result2.transactions[0])
        storeComputeGas('decide_loan_requests', op.decideLoanRequests, result2.transactions[1])
        storeComputeGas('process_loan_requests', op.processLoanRequests, result2.transactions[2])
        storeComputeGas('proxy_new_stake', op.proxyNewStake, result2.transactions[3])
        storeComputeGas('vset_changed', op.vsetChanged, result3.transactions[0])
        storeComputeGas('finish_participation', op.finishParticipation, result5.transactions[0])
        storeComputeGas('recover_stakes', op.recoverStakes, result5.transactions[1])
        storeComputeGas('proxy_recover_stake', op.proxyRecoverStake, result5.transactions[2])
        recordParkAndBatchGas(result5.transactions)
        // round 60 holds no bill now that deposits mint at once, so its collection answers burn_all at once
        storeComputeGas(
            'burn_all',
            op.burnAll,
            result6.transactions.find((t) => bodyOp(op.burnAll)(t.inMessage?.body)),
        )
        storeComputeGas(
            'last_bill_burned',
            op.lastBillBurned,
            result6.transactions.find((t) => bodyOp(op.lastBillBurned)(t.inMessage?.body)),
        )
        storeComputeGas('new_stake', op.newStake, result2.transactions[4])
        storeComputeGas('new_stake_ok', op.newStakeOk, result2.transactions[5])
        storeComputeGas('recover_stake', op.recoverStake, result5.transactions[3])
        storeComputeGas('recover_stake_ok', op.recoverStakeOk, result5.transactions[4])
    })

    it('should find max gas for loan when all requests are in the same bucket', async () => {
        let gas: Record<string, [bigint, BlockchainTransaction] | undefined> = {}

        const maxValidators = beginCell().storeUint(count, 16).storeUint(count, 16).storeUint(count, 16).endCell()
        setConfig(blockchain, config.validators, maxValidators)

        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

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
        const loanAddress1 = await treasury.getLoanAddress(borrower1.address, until1)
        const loanAddress2 = await treasury.getLoanAddress(borrower2.address, until1)
        const loan1 = blockchain.openContract(Loan.createFromAddress(loanAddress1))
        const loan2 = blockchain.openContract(Loan.createFromAddress(loanAddress2))
        const newStakeMsg1 = await createNewStakeMsg(loan1.address, until1)
        const newStakeMsg2 = await createNewStakeMsg(loan2.address, until1)
        await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg1,
        })

        const result1 = await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg1,
        })
        expect(result1.transactions).toHaveLength(2)
        gas = accumulateUsedGas(gas, result1.transactions)

        const state = await treasury.getTreasuryState()
        state.totalCoins = 1n
        state.totalTokens = 1n
        const sorted = state.participations.get(until1)?.sorted
        const requests = state.participations.get(until1)?.requests
        if (sorted == null || requests == null) {
            throw new Error('unexpected empty sorted or requests dicts')
        }
        const request = {
            minPayment: toNano('50'),
            borrowerRewardShare: 26214n,
            loanAmount: toNano('300000'),
            accrueAmount: 0n,
            stakeAmount: toNano('151'),
            requestFee: 0n,
            newStakeMsg: emptyNewStakeMsg,
        }
        const bucket = sorted.get(sorted.keys()[0])
        if (bucket == null) {
            throw new Error('unexpected empty bucket')
        }
        for (const i of Array(count - 1).keys()) {
            bucket.set(BigInt(i), Buffer.from([]))
            requests.set(BigInt(i), request)
        }
        sorted.set(sorted.keys()[0], bucket)
        const participation: Participation = {
            state: ParticipationState.Open,
            size: BigInt(count),
            sorted,
            requests,
        }
        state.participations.set(until1, participation)
        state.participations.set(until1 + 10n, { state: ParticipationState.Validating })
        state.participations.set(until1 + 20n, { state: ParticipationState.Held })
        state.totalBorrowersStake = state.totalBorrowersStake + toNano('151') * BigInt(count - 1)
        const fakeData = treasuryConfigToCell(state)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData,
                balance: (await treasury.getBalance()) + toNano('300151') * BigInt(count),
            }),
        )

        const result2 = await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg1,
        })
        expect(result2.transactions).toHaveLength(2)
        gas = accumulateUsedGas(gas, result2.transactions)

        const result3 = await treasury.sendRequestLoanV2(borrower2.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg2,
        })
        expect(result3.transactions).toHaveLength(3)
        gas = accumulateUsedGas(gas, result3.transactions)

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)
        const result4 = await treasury.sendParticipateInElection({ roundSince: until1 })

        expect(result4.transactions).toHaveTransaction({
            from: undefined,
            to: treasury.address,
            body: bodyOp(op.participateInElection),
            success: true,
            outMessagesCount: 1,
        })
        expect(result4.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            body: bodyOp(op.decideLoanRequests),
            success: true,
            outMessagesCount: 1,
        })
        expect(result4.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            body: bodyOp(op.processLoanRequests),
            success: true,
            outMessagesCount: (x) => x >= Math.min(count * 2, 100) && x <= Math.min(count * 2, 255),
        })
        expect(result4.transactions).toHaveTransaction({
            from: treasury.address,
            body: bodyOp(op.loanResult),
            aborted: true, // borrower account is dummy and not initialized
        })
        expect(result4.transactions).toHaveTransaction({
            from: treasury.address,
            body: bodyOp(op.proxyNewStake),
            success: true,
            outMessagesCount: 1,
        })
        expect(result4.transactions).toHaveTransaction({
            to: electorAddress,
            body: bodyOp(op.newStake),
            success: true,
            outMessagesCount: 1,
        })
        expect(result4.transactions).toHaveTransaction({
            from: electorAddress,
            body: bodyOp(op.newStakeOk),
            success: true,
            outMessagesCount: 0,
        })

        let sendNewStakeCount = 0n
        let requestRejectedCount = 0n
        for (const tx of result4.transactions) {
            const bodyOp = tx.inMessage?.body.beginParse().loadUint(32)
            if (bodyOp === op.proxyNewStake) {
                sendNewStakeCount += 1n
            } else if (bodyOp === op.requestRejected) {
                requestRejectedCount += 1n
            }
        }
        expect(sendNewStakeCount).toEqual(BigInt(count))
        expect(requestRejectedCount).toEqual(0n)

        gas = accumulateUsedGas(gas, result4.transactions)

        const vset3 = createVset(0n, 1n)
        setConfig(blockchain, config.currentValidators, vset3)
        const result5 = await treasury.sendVsetChanged({ roundSince: until1 })

        gas = accumulateUsedGas(gas, result5.transactions)

        const vset4 = createVset(1n, 2n)
        setConfig(blockchain, config.currentValidators, vset4)
        const result6 = await treasury.sendVsetChanged({ roundSince: until1 })

        gas = accumulateUsedGas(gas, result6.transactions)

        accumulateFees(result4.transactions)
        storeComputeGas('request_loan', op.requestLoanV2, (gas[op.requestLoanV2] ?? [])[1])
        storeComputeGas('participate_in_election', op.participateInElection, (gas[op.participateInElection] ?? [])[1])
        storeComputeGas('proxy_new_stake', op.proxyNewStake, (gas[op.proxyNewStake] ?? [])[1])
        storeComputeGas('new_stake', op.newStake, (gas[op.newStake] ?? [])[1])
        storeComputeGas('new_stake_ok', op.newStakeOk, (gas[op.newStakeOk] ?? [])[1])
        storeComputeGas('new_stake_error', op.newStakeError, (gas[op.newStakeError] ?? [])[1])
        storeComputeGas('recover_stake_result', op.recoverStakeResult, (gas[op.recoverStakeResult] ?? [])[1])
        storeComputeGas('vset_changed', op.vsetChanged, (gas[op.vsetChanged] ?? [])[1])
        storeAverageGas(result4.transactions)
    })

    it('should find max gas for loan when all requests are in different buckets', async () => {
        let gas: Record<string, [bigint, BlockchainTransaction] | undefined> = {}

        const maxValidators = beginCell().storeUint(count, 16).storeUint(count, 16).storeUint(count, 16).endCell()
        setConfig(blockchain, config.validators, maxValidators)

        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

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
        const loanAddress1 = await treasury.getLoanAddress(borrower1.address, until1)
        const loanAddress2 = await treasury.getLoanAddress(borrower2.address, until1)
        const loan1 = blockchain.openContract(Loan.createFromAddress(loanAddress1))
        const loan2 = blockchain.openContract(Loan.createFromAddress(loanAddress2))
        const newStakeMsg1 = await createNewStakeMsg(loan1.address, until1)
        const newStakeMsg2 = await createNewStakeMsg(loan2.address, until1)
        await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg1,
        })

        const result1 = await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg1,
        })
        expect(result1.transactions).toHaveLength(2)
        gas = accumulateUsedGas(gas, result1.transactions)

        const state = await treasury.getTreasuryState()
        state.totalCoins = 1n
        state.totalTokens = 1n
        const sorted = state.participations.get(until1)?.sorted
        const requests = state.participations.get(until1)?.requests
        if (sorted == null || requests == null) {
            throw new Error('unexpected empty sorted or requests dicts')
        }
        const request = {
            minPayment: toNano('50'),
            borrowerRewardShare: 26214n,
            loanAmount: toNano('300000'),
            accrueAmount: 0n,
            stakeAmount: toNano('151'),
            requestFee: 0n,
            newStakeMsg: emptyNewStakeMsg,
        }
        for (const i of Array(count - 1).keys()) {
            const bucketSingle = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Buffer(0))
            bucketSingle.set(BigInt(i), Buffer.from([]))
            sorted.set(BigInt(i), bucketSingle.set(BigInt(i), Buffer.from([])))
            requests.set(BigInt(i), request)
        }
        const participation: Participation = {
            state: ParticipationState.Open,
            size: BigInt(count),
            sorted,
            requests,
        }
        state.participations.set(until1, participation)
        state.participations.set(until1 + 10n, { state: ParticipationState.Validating })
        state.participations.set(until1 + 20n, { state: ParticipationState.Held })
        state.totalBorrowersStake = state.totalBorrowersStake + toNano('151') * BigInt(count - 1)
        const fakeData = treasuryConfigToCell(state)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData,
                balance: (await treasury.getBalance()) + toNano('300151') * BigInt(count),
            }),
        )

        const result2 = await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg1,
        })
        expect(result2.transactions).toHaveLength(2)
        gas = accumulateUsedGas(gas, result2.transactions)

        const result3 = await treasury.sendRequestLoanV2(borrower2.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg2,
        })
        expect(result3.transactions).toHaveLength(3)
        gas = accumulateUsedGas(gas, result3.transactions)

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)
        const result4 = await treasury.sendParticipateInElection({ roundSince: until1 })

        expect(result4.transactions).toHaveTransaction({
            from: undefined,
            to: treasury.address,
            body: bodyOp(op.participateInElection),
            success: true,
            outMessagesCount: 1,
        })
        expect(result4.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            body: bodyOp(op.decideLoanRequests),
            success: true,
            outMessagesCount: 1,
        })
        expect(result4.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            body: bodyOp(op.processLoanRequests),
            success: true,
            outMessagesCount: (x) => x >= Math.min(count * 2, 100) && x <= Math.min(count * 2, 255),
        })
        expect(result4.transactions).toHaveTransaction({
            from: treasury.address,
            body: bodyOp(op.loanResult),
            aborted: true, // borrower account is dummy and not initialized
        })
        expect(result4.transactions).toHaveTransaction({
            from: treasury.address,
            body: bodyOp(op.proxyNewStake),
            success: true,
            outMessagesCount: 1,
        })

        let sendNewStakeCount = 0n
        let requestRejectedCount = 0n
        for (const tx of result4.transactions) {
            const bodyOp = tx.inMessage?.body.beginParse().loadUint(32)
            if (bodyOp === op.proxyNewStake) {
                sendNewStakeCount += 1n
            } else if (bodyOp === op.requestRejected) {
                requestRejectedCount += 1n
            }
        }
        expect(sendNewStakeCount).toEqual(BigInt(count))
        expect(requestRejectedCount).toEqual(0n)

        gas = accumulateUsedGas(gas, result4.transactions)

        accumulateFees(result4.transactions)
        storeComputeGas('request_loan', op.requestLoanV2, (gas[op.requestLoanV2] ?? [])[1])
        storeComputeGas('participate_in_election', op.participateInElection, (gas[op.participateInElection] ?? [])[1])
        storeComputeGas('proxy_new_stake', op.proxyNewStake, (gas[op.proxyNewStake] ?? [])[1])
        storeComputeGas('new_stake', op.newStake, (gas[op.newStake] ?? [])[1])
        storeComputeGas('new_stake_ok', op.newStakeOk, (gas[op.newStakeOk] ?? [])[1])
        storeComputeGas('new_stake_error', op.newStakeError, (gas[op.newStakeError] ?? [])[1])
        storeComputeGas('recover_stake_result', op.recoverStakeResult, (gas[op.recoverStakeResult] ?? [])[1])
        storeAverageGas(result4.transactions)
    })

    it('should find max gas for loan when all requests are rejected', async () => {
        let gas: Record<string, [bigint, BlockchainTransaction] | undefined> = {}

        const maxValidators = beginCell().storeUint(count, 16).storeUint(count, 16).storeUint(count, 16).endCell()
        setConfig(blockchain, config.validators, maxValidators)

        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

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
        const loanAddress1 = await treasury.getLoanAddress(borrower1.address, until1)
        const loanAddress2 = await treasury.getLoanAddress(borrower2.address, until1)
        const loan1 = blockchain.openContract(Loan.createFromAddress(loanAddress1))
        const loan2 = blockchain.openContract(Loan.createFromAddress(loanAddress2))
        const newStakeMsg1 = await createNewStakeMsg(loan1.address, until1)
        const newStakeMsg2 = await createNewStakeMsg(loan2.address, until1)
        await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg1,
        })

        const result1 = await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg1,
        })
        expect(result1.transactions).toHaveLength(2)
        gas = accumulateUsedGas(gas, result1.transactions)

        const state = await treasury.getTreasuryState()
        state.totalCoins = 1n
        state.totalTokens = 1n
        const sorted = state.participations.get(until1)?.sorted
        const requests = state.participations.get(until1)?.requests
        if (sorted == null || requests == null) {
            throw new Error('unexpected empty sorted or requests dicts')
        }
        const request = {
            minPayment: toNano('50'),
            borrowerRewardShare: 26214n,
            loanAmount: toNano('300000'),
            accrueAmount: 0n,
            stakeAmount: toNano('151'),
            requestFee: 0n,
            newStakeMsg: emptyNewStakeMsg,
        }
        for (const i of Array(count - 1).keys()) {
            const bucketSingle = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Buffer(0))
            bucketSingle.set(BigInt(i), Buffer.from([]))
            sorted.set(BigInt(i), bucketSingle.set(BigInt(i), Buffer.from([])))
            requests.set(BigInt(i), request)
        }
        const participation: Participation = {
            state: ParticipationState.Open,
            size: BigInt(count),
            sorted,
            requests,
        }
        state.participations.set(until1, participation)
        state.participations.set(until1 + 10n, { state: ParticipationState.Validating })
        state.participations.set(until1 + 20n, { state: ParticipationState.Held })
        state.totalBorrowersStake = state.totalBorrowersStake + toNano('151') * BigInt(count - 1)
        const fakeData = treasuryConfigToCell(state)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData,
                balance: (await treasury.getBalance()) + toNano('151') * BigInt(count),
            }),
        )

        const result2 = await treasury.sendRequestLoanV2(borrower1.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg1,
        })
        expect(result2.transactions).toHaveLength(2)
        gas = accumulateUsedGas(gas, result2.transactions)

        const result3 = await treasury.sendRequestLoanV2(borrower2.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '10000000', // never binds, but takes the capped path
            newStakeMsg: newStakeMsg2,
        })
        expect(result3.transactions).toHaveLength(3)
        gas = accumulateUsedGas(gas, result3.transactions)

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)
        const result4 = await treasury.sendParticipateInElection({ roundSince: until1 })

        expect(result4.transactions).toHaveTransaction({
            from: undefined,
            to: treasury.address,
            body: bodyOp(op.participateInElection),
            success: true,
            outMessagesCount: 1,
        })
        expect(result4.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            body: bodyOp(op.decideLoanRequests),
            success: true,
            outMessagesCount: 1,
        })
        expect(result4.transactions).toHaveTransaction({
            from: treasury.address,
            to: treasury.address,
            body: bodyOp(op.processLoanRequests),
            success: true,
            outMessagesCount: (x) => x >= Math.min(count, 100) && x <= Math.min(count, 255),
        })
        expect(result4.transactions).toHaveTransaction({
            from: treasury.address,
            body: bodyOp(op.requestRejected),
            aborted: true, // borrower account is dummy and not initialized
        })

        let sendNewStakeCount = 0n
        let requestRejectedCount = 0n
        for (const tx of result4.transactions) {
            const bodyOp = tx.inMessage?.body.beginParse().loadUint(32)
            if (bodyOp === op.proxyNewStake) {
                sendNewStakeCount += 1n
            } else if (bodyOp === op.requestRejected) {
                requestRejectedCount += 1n
            }
        }
        expect(sendNewStakeCount).toEqual(0n)
        expect(requestRejectedCount).toEqual(BigInt(count))

        gas = accumulateUsedGas(gas, result4.transactions)

        accumulateFees(result4.transactions)
        storeComputeGas('request_loan', op.requestLoanV2, (gas[op.requestLoanV2] ?? [])[1])
        storeComputeGas('participate_in_election', op.participateInElection, (gas[op.participateInElection] ?? [])[1])
        storeAverageGas(result4.transactions)
    })

    it(
        'should find max gas for loan when recovering stakes',
        async () => {
            let gas: Record<string, [bigint, BlockchainTransaction] | undefined> = {}

            const maxValidators = beginCell().storeUint(count, 16).storeUint(count, 16).storeUint(count, 16).endCell()
            setConfig(blockchain, config.validators, maxValidators)

            const times = await treasury.getTimes()
            const electedFor = times.nextRoundSince - times.currentRoundSince
            const since1 = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
            const until1 = since1 + electedFor
            const vset1 = createVset(since1, until1)
            setConfig(blockchain, config.currentValidators, vset1)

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

            const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
            for (const i of Array(count).keys()) {
                const borrower = await blockchain.treasury('borrower ' + i.toString())
                const loanAddress = await treasury.getLoanAddress(borrower.address, until1)
                credits.set(BigInt('0x' + loanAddress.hash.toString('hex')), toNano('350200'))
                const newStakeMsg = await createNewStakeMsg(loanAddress, until1)
                const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
                    value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
                    roundSince: until1,
                    loanAmount: '300000',
                    seatFee: '50',
                    maxStake: '10000000', // never binds, but takes the capped path
                    newStakeMsg,
                })
                expect(result.transactions).toHaveLength(2)
                gas = accumulateUsedGas(gas, result.transactions)
            }

            const state1 = await treasury.getTreasuryState()
            state1.totalCoins = 1n
            state1.totalTokens = 1n
            state1.participations.set(until1 + 10n, { state: ParticipationState.Validating })
            state1.participations.set(until1 + 20n, { state: ParticipationState.Held })
            const fakeData1 = treasuryConfigToCell(state1)
            await blockchain.setShardAccount(
                treasury.address,
                createShardAccount({
                    workchain: 0,
                    address: treasury.address,
                    code: treasuryCode,
                    data: fakeData1,
                    balance: (await treasury.getBalance()) + toNano('300001') * BigInt(count),
                }),
            )

            const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
            const until2 = since2 + electedFor
            const vset2 = createVset(since2, until2)
            setConfig(blockchain, config.currentValidators, vset2)
            setConfig(blockchain, config.nextValidators, null)
            const result1 = await treasury.sendParticipateInElection({ roundSince: until1 })

            expect(result1.transactions).toHaveTransaction({
                from: undefined,
                to: treasury.address,
                body: bodyOp(op.participateInElection),
                success: true,
                outMessagesCount: 1,
            })
            expect(result1.transactions).toHaveTransaction({
                from: treasury.address,
                to: treasury.address,
                body: bodyOp(op.decideLoanRequests),
                success: true,
                outMessagesCount: 1,
            })
            expect(result1.transactions).toHaveTransaction({
                from: treasury.address,
                to: treasury.address,
                body: bodyOp(op.processLoanRequests),
                success: true,
                outMessagesCount: (x) => x >= Math.min(count * 2, 100) && x <= Math.min(count * 2, 255),
            })
            expect(result1.transactions).toHaveTransaction({
                to: electorAddress,
                body: bodyOp(op.newStake),
                success: true,
                outMessagesCount: 1,
            })
            expect(result1.transactions).toHaveTransaction({
                from: electorAddress,
                body: bodyOp(op.newStakeOk),
                success: true,
                outMessagesCount: 0,
            })
            expect(result1.transactions).not.toHaveTransaction({
                from: treasury.address,
                body: bodyOp(op.requestRejected),
            })

            gas = accumulateUsedGas(gas, result1.transactions)

            const vset3 = createVset(0n, 1n)
            setConfig(blockchain, config.currentValidators, vset3)
            const result2 = await treasury.sendVsetChanged({ roundSince: until1 })
            gas = accumulateUsedGas(gas, result2.transactions)

            const vset4 = createVset(1n, 2n)
            setConfig(blockchain, config.currentValidators, vset4)
            const result3 = await treasury.sendVsetChanged({ roundSince: until1 })
            gas = accumulateUsedGas(gas, result3.transactions)

            await blockchain.setShardAccount(
                electorAddress,
                createShardAccount({
                    workchain: -1,
                    address: electorAddress,
                    code: electorCode,
                    data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }), credits }),
                    balance: toNano('350200') * BigInt(count) + toNano('1'),
                }),
            )

            const state2 = await treasury.getTreasuryState()
            const participation = state2.participations.get(until1) ?? {}
            participation.stakeHeldUntil = 0n // set stake_held_until to zero
            state2.participations.set(until1, participation)
            // clear rounds still owing a reward so the ordering barrier lets round `until1` burn,
            // and the scan walks the entire dict, which is the worst case for gas
            state2.participations.set(30n, { state: ParticipationState.Burning })
            state2.participations.set(40n, { state: ParticipationState.Burning })
            state2.participations.set(50n, { state: ParticipationState.Burning })
            state2.participations.set(60n, { state: ParticipationState.Burning })
            const fakeData2 = treasuryConfigToCell(state2)
            await blockchain.setShardAccount(
                treasury.address,
                createShardAccount({
                    workchain: 0,
                    address: treasury.address,
                    code: treasuryCode,
                    data: fakeData2,
                    balance: toNano('10') + toNano('1') * BigInt(count),
                }),
            )

            const beforeFinish = blockchain.snapshot()
            const result4 = await treasury.sendFinishParticipation({ roundSince: until1 })

            expect(result4.transactions).toHaveTransaction({
                from: undefined,
                to: treasury.address,
                body: bodyOp(op.finishParticipation),
                success: true,
                outMessagesCount: 1,
            })
            expect(result4.transactions).toHaveTransaction({
                from: treasury.address,
                to: treasury.address,
                body: bodyOp(op.recoverStakes),
                success: true,
                outMessagesCount: (x) => x >= Math.min(count, 60) && x <= Math.min(count, 255),
            })
            expect(result4.transactions).toHaveTransaction({
                from: treasury.address,
                body: bodyOp(op.proxyRecoverStake),
                success: true,
                outMessagesCount: 1,
            })
            expect(result4.transactions).toHaveTransaction({
                to: electorAddress,
                body: bodyOp(op.recoverStake),
                success: true,
                outMessagesCount: 1,
            })
            expect(result4.transactions).toHaveTransaction({
                from: electorAddress,
                body: bodyOp(op.recoverStakeOk),
                success: true,
                outMessagesCount: 1,
            })
            // every answer parks, and the last one starts the batch
            expect(result4.transactions).toHaveTransaction({
                to: treasury.address,
                body: bodyOp(op.recoverStakeResult),
                success: true,
                outMessagesCount: 0,
            })
            expect(result4.transactions).toHaveTransaction({
                to: treasury.address,
                body: bodyOp(op.recoverStakeResult),
                success: true,
                outMessagesCount: 1,
            })
            expectBatchSettled([result4.transactions])

            gas = accumulateUsedGas(gas, result4.transactions)

            let recoverStakeCount = 0
            for (const tx of result4.transactions) {
                const bodyOp = tx.inMessage?.body.beginParse().loadUint(32)
                if (bodyOp === op.proxyRecoverStake) {
                    recoverStakeCount += 1
                }
            }
            expect(recoverStakeCount).toEqual(count)

            accumulateFees(result1.transactions)
            accumulateFees(result4.transactions)
            storeComputeGas('request_loan', op.requestLoanV2, (gas[op.requestLoanV2] ?? [])[1])
            storeComputeGas(
                'participate_in_election',
                op.participateInElection,
                (gas[op.participateInElection] ?? [])[1],
            )
            storeComputeGas('proxy_new_stake', op.proxyNewStake, (gas[op.proxyNewStake] ?? [])[1])
            storeComputeGas('new_stake', op.newStake, (gas[op.newStake] ?? [])[1])
            storeComputeGas('new_stake_ok', op.newStakeOk, (gas[op.newStakeOk] ?? [])[1])
            storeComputeGas('vset_changed', op.vsetChanged, (gas[op.vsetChanged] ?? [])[1])
            storeComputeGas('finish_participation', op.finishParticipation, (gas[op.finishParticipation] ?? [])[1])
            storeComputeGas('proxy_recover_stake', op.proxyRecoverStake, (gas[op.proxyRecoverStake] ?? [])[1])
            storeComputeGas('recover_stake', op.recoverStake, (gas[op.recoverStake] ?? [])[1])
            storeComputeGas('recover_stake_ok', op.recoverStakeOk, (gas[op.recoverStakeOk] ?? [])[1])
            recordParkAndBatchGas(result4.transactions)
            storeComputeGas('burn_all', op.burnAll, (gas[op.burnAll] ?? [])[1])
            storeComputeGas('last_bill_burned', op.lastBillBurned, (gas[op.lastBillBurned] ?? [])[1])
            storeAverageGas(result1.transactions)
            storeAverageGas(result4.transactions)

            // The same finish, with the chain stopped after its first batch message: the message it queued
            // is never delivered. retry_settle_parked restarts it, for the halter or the governor, and every
            // loan settles once across the two.
            await blockchain.loadFrom(beforeFinish)
            const finish = external({
                to: treasury.address,
                body: beginCell()
                    .storeUint(op.finishParticipation, 32)
                    .storeUint(0, 64)
                    .storeUint(until1, 32)
                    .endCell(),
            })
            // a queue of its own (allowParallel): what is left in the default queue would run with the next
            // message sent, and the chain would not stay stopped
            const stopped: BlockchainTransaction[] = []
            const iterator = await blockchain.sendMessageIter(finish, { allowParallel: true })
            for (;;) {
                const step = await iterator.next()
                if (step.done === true) throw new Error('the chain ended before its second batch message')
                stopped.push(step.value)
                const body = step.value.inMessage?.body ?? Cell.EMPTY
                if (bodyOp(op.settleParkedLoans)(body)) {
                    break
                }
            }
            expect((await treasury.getTreasuryState()).participations.get(until1)?.state).toBe(
                ParticipationState.Recovering,
            )
            const partial = stopped
                .filter((tx) => bodyOp(op.settleParkedLoans)(tx.inMessage?.body ?? Cell.EMPTY))
                .flatMap((tx) => [...tx.outMessages.values()])
                .filter((m) => bodyOp(op.loanResult)(m.body)).length
            expect(partial).toBeGreaterThan(0)
            expect(partial).toBeLessThan(count)
            const someone = await blockchain.treasury('someone')
            const refused = await treasury.sendRetrySettleParked(someone.getSender(), {
                value: toNano('1'),
                roundSince: until1,
            })
            expect(refused.transactions).toHaveTransaction({
                to: treasury.address,
                body: bodyOp(op.retrySettleParked),
                success: false,
            })
            const restart = await treasury.sendRetrySettleParked(halter.getSender(), {
                value: toNano('1'),
                roundSince: until1,
            })
            expect(restart.transactions).toHaveTransaction({
                from: halter.address,
                to: treasury.address,
                body: bodyOp(op.retrySettleParked),
                success: true,
                outMessagesCount: 1,
            })
            expectBatchSettled([stopped, restart.transactions])
            expect((await treasury.getTreasuryState()).participations.get(until1)?.state).not.toBe(
                ParticipationState.Recovering,
            )
        },
        6000 * 1000,
    )

    // Checks a round's batch settlement across the given runs: every settle_parked_loans message succeeds
    // within its gas and the 255-action limit, and each of the `count` loans gets one
    // loan_result, one seat fee and one log_repayment, with one burn_all for the round. (These loans pay no
    // burn: the borrower fee is 0.)
    function expectBatchSettled(runs: BlockchainTransaction[][]) {
        const txs = runs.flat()
        const ofOp = (o: number) => txs.filter((tx) => bodyOp(o)(tx.inMessage?.body ?? Cell.EMPTY))
        const batch = ofOp(op.settleParkedLoans)
        expect(batch.length).toBeGreaterThan(2)
        for (const tx of batch) {
            const desc = tx.description
            if (desc.type !== 'generic' || desc.computePhase.type !== 'vm') {
                throw new Error('settle_parked_loans did not run')
            }
            expect(desc.computePhase.success).toBe(true)
            expect(desc.computePhase.gasUsed).toBeLessThan(desc.computePhase.gasLimit)
            expect(desc.computePhase.gasUsed).toBeLessThan(1000000n) // the basechain gas_limit
            expect(desc.actionPhase?.success).toBe(true)
            expect(desc.actionPhase?.skippedActions).toBe(0)
            expect(desc.actionPhase?.totalActions).toBeLessThanOrEqual(255)
        }
        // counted as the batch sent them: a stopped run never delivers what its last message sent
        const sentByBatch = (o: number) =>
            batch.flatMap((tx) => [...tx.outMessages.values()]).filter((m) => bodyOp(o)(m.body)).length
        expect(sentByBatch(op.loanResult)).toBe(count)
        expect(sentByBatch(op.takeSeatFee)).toBe(count)
        expect(sentByBatch(op.burnAll)).toBe(1)
        expect(ofOp(op.lastBillBurned)).toHaveLength(1)
        const repayments = txs.flatMap((tx) =>
            tx.externals.filter((e) => (e.info.dest as { value?: bigint } | undefined)?.value === 2n),
        )
        expect(repayments).toHaveLength(count)
        const borrowers = new Set(
            repayments.map((e) => {
                const b = e.body.beginParse()
                b.skip(32)
                for (let i = 0; i < 7; i++) b.loadCoins()
                return b.loadAddress().toRawString()
            }),
        )
        expect(borrowers.size).toBe(count)
    }

    // An external message runs on a 10,000 gas credit until accept_message. The routes reject before it, so
    // a rejection must fit the credit with room to spare on the largest state mainnet can hold. The balance
    // is set high here, so only the credit caps it. Gas is read from the VM log of the failed run
    // ('vm_logs_gas' prints "gas remaining" after each instruction); a rejected external has no transaction
    // in the sandbox result, only an EmulationError carrying that log.
    it('should keep the gas of rejected external messages under the credit with a 20% margin', async () => {
        const externalGasLimit = 8000n // 80% of the 10,000 credit
        const maxValidators = beginCell().storeUint(count, 16).storeUint(count, 16).storeUint(count, 16).endCell()
        setConfig(blockchain, config.validators, maxValidators)

        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const now = BigInt(Math.floor(Date.now() / 1000))
        const until1 = now + electedFor / 2n
        const vset1 = createVset(now - electedFor / 2n, until1)
        setConfig(blockchain, config.currentValidators, vset1)

        const state = await treasury.getTreasuryState()
        const sorted = Dictionary.empty<bigint, Dictionary<bigint, unknown>>(
            Dictionary.Keys.BigUint(120),
            sortedDictionaryValue,
        )
        const requests = Dictionary.empty<bigint, Request>(Dictionary.Keys.BigUint(256), requestDictionaryValue)
        const request = {
            minPayment: toNano('50'),
            borrowerRewardShare: 26214n,
            loanAmount: toNano('300000'),
            accrueAmount: 0n,
            stakeAmount: toNano('151'),
            requestFee: 0n,
            newStakeMsg: emptyNewStakeMsg,
        }
        for (const i of Array(count).keys()) {
            const bucketSingle = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Buffer(0))
            bucketSingle.set(BigInt(i), Buffer.from([]))
            sorted.set(BigInt(i), bucketSingle)
            requests.set(BigInt(i), request)
        }
        const big = { size: BigInt(count), sorted, requests }
        const open = until1 + 100000n // too soon to participate
        const validating = until1 + 100010n
        const held = until1 + 100020n
        state.participations.set(open, { ...big, state: ParticipationState.Open })
        state.participations.set(validating, { ...big, state: ParticipationState.Validating })
        state.participations.set(held, { ...big, state: ParticipationState.Held, stakeHeldUntil: now + 1000000n })
        // the vset hash of a validating participation equals the live one, so vset_changed rejects after hashing
        const vsetHash = BigInt('0x' + vset1.hash().toString('hex'))
        const validatingParticipation = state.participations.get(validating)
        if (validatingParticipation == null) {
            throw new Error('unexpected empty participation')
        }
        validatingParticipation.currentVsetHash = vsetHash
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(state),
                balance: toNano('100000'),
            }),
        )

        const measure = async (send: () => Promise<unknown>) => {
            const previous = blockchain.verbosity
            blockchain.verbosity = { ...previous, vmLogs: 'vm_logs_gas', print: false }
            try {
                await send()
            } catch (e) {
                const logs = (e as EmulationError).vmLogs ?? ''
                const remaining = [...logs.matchAll(/gas remaining: (-?\d+)/g)].map((m) => BigInt(m[1]))
                if (remaining.length === 0) {
                    throw e
                }
                return { exitCode: (e as EmulationError).exitCode, used: 10000n - remaining[remaining.length - 1] }
            } finally {
                blockchain.verbosity = previous
            }
            throw new Error('the external message was accepted')
        }

        const routes = {
            participate_in_election: await measure(() => treasury.sendParticipateInElection({ roundSince: open })),
            vset_changed: await measure(() => treasury.sendVsetChanged({ roundSince: validating })),
            finish_participation: await measure(() => treasury.sendFinishParticipation({ roundSince: held })),
        }
        for (const [name, { exitCode, used }] of Object.entries(routes)) {
            console.log(`external gas before accept, ${name}: ${String(used)} (exit code ${String(exitCode)})`)
            expect(used).toBeLessThan(externalGasLimit)
        }
    })

    it('should increase gas fees of loans by 10%', () => {
        for (const [key, value] of Object.entries(gasUsed)) {
            if (loanKeys.includes(key)) {
                gasUsed[key] = BigInt(Math.ceil((Number(value) * 1.1) / 1000) * 1000)
            }
        }
    })

    // gas::revise_loan is what a revision pays for its gas, and nothing else a revision pays covers it. Bidders choose
    // their rates, loans and addresses, so this is the deepest book of 100 bids that those choices allow, with addresses
    // nobody could find in practice. Each of the other bids makes one more fork on the path to the revised one:
    // - in the sorted dictionary, a key that first differs from the revised key at another bit: 40 bits of rate, then
    //   12 bits of loan
    // - in the requests, an address that first differs from the revised address at another bit
    // - in the bucket of the revised key, the bids left over, with the addresses that share the most with it
    // Seven other rounds are open. See docs/specs/2026-12-26-revision-fee-and-firm-rates.md.
    for (const eviction of [false, true]) {
        const which = eviction ? 'that takes the eviction ' : ''
        it(`should find max gas for a revision ${which}in the deepest book of 100 bids`, async () => {
            blockchain.now = Math.floor(Date.now() / 1000)
            const start = BigInt(blockchain.now)
            const before = await treasury.getTimes()
            const electedFor = before.nextRoundSince - before.currentRoundSince
            setConfig(blockchain, config.currentValidators, createVset(start, start + electedFor))
            const setMaxValidators = (max: number) => {
                const cell = beginCell().storeUint(max, 16).storeUint(max, 16).storeUint(13, 16).endCell()
                setConfig(blockchain, config.validators, cell)
            }
            setMaxValidators(count)
            const times = await treasury.getTimes()
            const roundSince = times.nextRoundSince
            blockchain.now = Number(times.participateSince) - 14400 - 1000 // before the last 15 minutes

            // the live limits, and seven more rounds whose keys fork off the path to this one
            const state = await treasury.getTreasuryState()
            state.minRequestStake = 700000n
            state.maxStakeLimit = 3000000n
            state.minSeatRate = 50000n
            state.borrowerFee = 32768n
            state.participations = Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue)
            for (let bit = 0n; bit < 7n; bit++) {
                state.participations.set(roundSince ^ (1n << bit), {
                    state: ParticipationState.Held,
                    pendingTake: toNano('1'),
                    totalStaked: toNano('1'),
                    rateP: 1n,
                    weightW: 1n,
                    gainG: 1n,
                    referenceYield: 1n,
                })
            }
            await blockchain.setShardAccount(
                treasury.address,
                createShardAccount({
                    workchain: 0,
                    address: treasury.address,
                    code: treasuryCode,
                    data: treasuryConfigToCell(state),
                    balance: toNano('20'),
                }),
            )

            // A sort key is 40 bits of rate (in 2^-48) and then the complement of the loan (in 2^40 nanoGRAM).
            const revisedKey = { rate: 1n << 34n, loanComplement: 2048n }
            const keys: { rate: bigint; loanComplement: bigint }[] = []
            for (let bit = 0n; bit < 40n; bit++) {
                if (bit !== 34n) {
                    keys.push({ ...revisedKey, rate: revisedKey.rate ^ (1n << bit) })
                } else if (!eviction) {
                    // below the revised key. With an eviction the revised key is the lowest one, so that the eviction
                    // walks the same deep path again.
                    keys.push({ ...revisedKey, rate: 7n << 31n })
                }
            }
            for (let bit = 0n; bit < 12n; bit++) {
                if (bit !== 11n) {
                    keys.push({ ...revisedKey, loanComplement: revisedKey.loanComplement ^ (1n << bit) })
                } else if (!eviction) {
                    keys.push({ ...revisedKey, loanComplement: 1500n })
                }
            }
            const forks = keys.length
            while (keys.length < count - 1) {
                keys.push(revisedKey)
            }

            // the revised address starts with 98 ones, and neighbor number n leaves it n bits earlier than the first
            const random = (seed: string) => BigInt('0x' + createHash('sha256').update(seed).digest('hex'))
            const longestPrefix = 98
            const revisedAddress = ((1n << 256n) - 1n) ^ (1n << BigInt(255 - longestPrefix))
            const neighborAddress = (n: number) => {
                if (n > longestPrefix) return random('neighbor')
                const bit = BigInt(255 - longestPrefix + n)
                return (((revisedAddress ^ (1n << bit)) >> bit) << bit) | (random(String(n)) & ((1n << bit) - 1n))
            }
            const toAddress = (hash: bigint) => new Address(0, Buffer.from(hash.toString(16).padStart(64, '0'), 'hex'))

            // no real wallet stands behind these addresses, so their messages are made here
            const maxFactor = 294912 // config 17's, 4.5
            const newStakeMsg = beginCell()
                .storeUint(0, 256)
                .storeUint(0, 32)
                .storeUint(maxFactor, 32)
                .storeUint(0, 256)
                .storeRef(beginCell().storeUint(0, 512))
                .endCell()
            const send = async (hash: bigint, key: { rate: bigint; loanComplement: bigint }, value: bigint) => {
                const loanUnits = 4096n - key.loanComplement
                // a loan of whole units and a half; the smallest needs almost a whole one to reach the minimum loan
                const loanAmount = (loanUnits << 40n) + (loanUnits < 640n ? (1n << 40n) - 1n : 1n << 39n)
                const body = beginCell()
                    .storeUint(op.requestLoanV2, 32)
                    .storeUint(0, 64)
                    .storeUint(roundSince, 32)
                    .storeCoins(loanAmount)
                    .storeCoins((key.rate * loanAmount + (1n << 48n) - 1n) >> 48n)
                    .storeCoins(1n) // a cap, which is raised to the stake ceiling and makes the request larger
                    .storeRef(newStakeMsg)
                    .endCell()
                const from = toAddress(hash)
                const result = await blockchain.sendMessage(internal({ from, to: treasury.address, value, body }))
                expect(result.transactions).toHaveTransaction({ from, to: treasury.address, success: true })
                return result
            }
            const surplus = async () => {
                const after = await treasury.getTreasuryState()
                return (await treasury.getBalance()) - after.totalBorrowersStake - after.totalRequestFees
            }

            const collateral = fees.requestLoanFee + toNano('7000')
            await send(revisedAddress, revisedKey, collateral)
            for (let i = 0; i < keys.length; i++) {
                // the bids in the bucket of the revised key get the addresses closest to the revised one
                const neighbor = i < forks ? count - 1 - forks + i : i - forks
                await send(neighborAddress(neighbor), keys[i], collateral)
            }
            const participation = await treasury.getParticipation(roundSince)
            expect(participation.size).toEqual(BigInt(count))
            expect(participation.sorted?.size).toEqual(forks + 1)

            if (eviction) {
                setMaxValidators(count - 1)
            }
            const surplusBefore = await surplus()
            const result = await send(revisedAddress, revisedKey, toNano('0.03'))
            expect((await treasury.getParticipation(roundSince)).size).toEqual(BigInt(eviction ? count - 1 : count))
            expect((await treasury.getLoanRequest(roundSince, toAddress(revisedAddress))).found).toBe(true)
            expect(await surplus()).toBeGreaterThan(surplusBefore)
            const used = extractUsedGas(result.transactions[0])
            console.log(`revise_loan, deepest book of 100 bids${eviction ? ', with an eviction' : ''}:`, used)
            if (eviction) {
                // more than a revision pays for: the fee that the evicted request had prepaid covers it
                expect(used).toBeLessThan(450000n)
            } else {
                storeComputeGas('revise_loan', op.requestLoanV2, result.transactions[0])
                expect(used).toBeGreaterThan(270000n) // the book is still the deep one
            }
        }, 300000) // 100 bids take longer than the default 30 seconds on a loaded machine
    }

    // Guards the declared gas::* constants against the gas the ops actually burn. Users pre-pay fees derived from
    // these constants — and wallet.fc carries a frozen copy of the fee functions — so a constant that no longer
    // covers its op silently under-charges. This compares against rawGasUsed, i.e. the measured maximum, not the
    // 10%-inflated loan figures: the property being guarded is "declared >= actual cost".
    //
    // That keeps the check free of flakiness without a made-up tolerance. The non-loan ops are deterministic, so
    // their exact measured value is a hard bound. The loan ops are not — their gas depends on the randomly
    // generated validator keys in createNewStakeMsg — but their constants are stored with the 10% margin the test
    // above adds, and the observed spread is a few hundred gas, so the margin already absorbs it.
    //
    // pinnedShortfalls holds constants that are knowingly left below their measured cost, with the exact gap
    // recorded so it cannot widen unnoticed. gas::migrate_wallet is there because it is the only stale constant
    // that feeds a fee function compiled into wallet.fc — upgrade_wallet_fee — so raising it moves the Wallet code
    // hash and the repo stops compiling to the wallet that is deployed on mainnet. Reproducing deployed bytecode
    // from source is worth more than these 646 gas: already-deployed wallets carry their own frozen copy of the
    // fee either way, so raising it here would not repair a single one of them, and the wallet upgrade flow is
    // driven by the webapp, which funds it properly. Someone bypassing that flow still has roughly 10,380 gas of
    // real headroom, from forward fees budgeted for messages that are never sent and the storage reserve the
    // wallet sweeps in. Raise the constant and delete the pin when the next wallet and parent version ship.
    //
    // The gap widened from 646 to 953 with the borrower fee, from 953 to 1142 with the round duration, and from
    // 1142 to 1335 with the two-round rate window. Note where it did NOT come from: op::migrate_wallet is handled
    // by the TREASURY, not by a wallet -- parent.fc sends it there -- so what grew is the treasury handler, which
    // now unpacks two more fields from the extension. Every widening so far has this same shape, and the +193 here
    // is the plain cost of parsing mid_rate and mid_round out of the extension cell: gas::deposit_coins,
    // gas::reserve_tokens and gas::burn_tokens all moved by exactly the same 193. So the reason for the pin is
    // intact: gas::migrate_wallet is read by upgrade_wallet_fee in utils.fc, which is compiled into wallet.fc, and
    // raising it would move the Wallet hash away from the bytecode on mainnet to fix a shortfall in a contract
    // that is being replaced anyway.
    it('should declare gas constants that cover the measured gas', () => {
        const declared = readDeclaredGas()
        const problems: string[] = []

        for (const label of Object.keys(rawGasUsed).sort()) {
            const used = rawGasUsed[label]
            const frozen = declared.get(label)
            const cost = declared.get(label + costSuffix)
            // Where a twin exists it is the number that must cover the measurement; the frozen one is a fee
            // basis, not a claim about cost. The twin must never sit BELOW the basis, or the fee would be
            // over-charging and the twin would be the stale one.
            const value = cost ?? frozen
            if (frozen == null) {
                problems.push(`gas::${label} is measured at ${used.toString()} but is not declared in ${constantsFile}`)
            } else if (cost != null && cost < frozen) {
                problems.push(
                    `gas::${label}${costSuffix} is ${cost.toString()}, below the frozen gas::${label} of ` +
                        `${frozen.toString()} — the twin records what the op costs, so it can only be higher`,
                )
            } else if (value != null && value < used) {
                const which = cost != null ? label + costSuffix : label
                problems.push(
                    `gas::${which} is declared as ${value.toString()} but the op uses ${used.toString()} gas ` +
                        `(short by ${(used - value).toString()}) — raise it in ${constantsFile}`,
                )
            }
        }

        for (const label of [...declared.keys()].sort()) {
            if (label.endsWith(costSuffix)) {
                // A twin describes an op measured under its base name, and is only there while the base is
                // frozen. One whose base now covers the measurement has outlived its reason.
                const base = label.slice(0, -costSuffix.length)
                const frozen = declared.get(base)
                if (rawGasUsed[base] == null) {
                    problems.push(
                        `gas::${label} has no gas::${base} being measured — a cost twin without an op ` +
                            'describes nothing',
                    )
                } else if (frozen != null && frozen >= rawGasUsed[base]) {
                    problems.push(
                        `gas::${base} now covers its op on its own — drop gas::${label}, the reason for ` +
                            'it is gone',
                    )
                }
                continue
            }
            if (rawGasUsed[label] == null) {
                problems.push(
                    `gas::${label} is declared in ${constantsFile} but no test measures it — ` +
                        'add a storeComputeGas call for it, or drop the constant',
                )
            }
        }

        if (problems.length > 0) {
            throw new Error('Declared gas constants are out of date:\n  - ' + problems.join('\n  - '))
        }
    })
})

function extractUsedGas(tx: BlockchainTransaction): bigint {
    const logs = tx.blockchainLogs
    const usedIndex = logs.indexOf('used=')
    const commaIndex = logs.indexOf(',', usedIndex)
    if (usedIndex === -1) {
        return 0n
    }
    if (logs.lastIndexOf('used=') !== usedIndex) {
        throw new Error('unexpected second "used" field in calculating gas')
    }
    return BigInt(logs.substring(usedIndex + 5, commaIndex))
}

function storeComputeGas(opLabel: string, opCode: number, tx: BlockchainTransaction | undefined) {
    if (tx == null) {
        throw new Error('no transaction to compute gas for op ' + opLabel)
    }
    if (!bodyOp(opCode)(tx.inMessage?.body ?? Cell.EMPTY) && !bodyOp(0)(tx.inMessage?.body ?? Cell.EMPTY)) {
        throw new Error('invalid transaction to log compute gas for op ' + opLabel)
    }
    recordGas(opLabel, extractUsedGas(tx))
}

// gas::recover_stake_result covers a parked answer and its share of the batch that settles it
// (docs/specs/2026-12-16-recovery-retry-and-governance-guards.md, Decision 8): the costliest park plus the gas of
// every settle_parked_loans message of the round, shared among its parked answers, rounded up.
function recordParkAndBatchGas(txs: BlockchainTransaction[]) {
    const parks = txs.filter((tx) => bodyOp(op.recoverStakeResult)(tx.inMessage?.body ?? Cell.EMPTY))
    const batch = txs.filter((tx) => bodyOp(op.settleParkedLoans)(tx.inMessage?.body ?? Cell.EMPTY))
    if (parks.length === 0 || batch.length === 0) {
        throw new Error('no parked answer or no batch to log compute gas for op recover_stake_result')
    }
    const park = parks.map(extractUsedGas).reduce((a, b) => (a > b ? a : b))
    const batchGas = batch.map(extractUsedGas).reduce((a, b) => a + b)
    const answers = BigInt(parks.length)
    const share = (batchGas + answers - 1n) / answers
    console.log(
        `recover_stake_result: park ${park.toString()} + batch ${batchGas.toString()} over ` +
            `${answers.toString()} answers (${batch.length.toString()} messages) = ${(park + share).toString()}`,
    )
    recordGas('recover_stake_result', park + share)
}

function recordGas(opLabel: string, usedGas: bigint) {
    if (gasUsed[opLabel] == null || gasUsed[opLabel] < usedGas) {
        gasUsed[opLabel] = usedGas
    }
    if (rawGasUsed[opLabel] == null || rawGasUsed[opLabel] < usedGas) {
        rawGasUsed[opLabel] = usedGas
    }
}

// Reads `const int gas::<name> = <n>;` out of constants.fc so that the check below compares against the real
// declarations instead of a copy in TypeScript that would silently drift out of date.
function readDeclaredGas(): Map<string, bigint> {
    const source = readFileSync(join(__dirname, '..', constantsFile), 'utf-8')
    const declared = new Map<string, bigint>()
    const pattern = /^\s*const int gas::(\w+)\s*=\s*(\d+);/gm
    let match: RegExpExecArray | null
    while ((match = pattern.exec(source)) != null) {
        declared.set(match[1], BigInt(match[2]))
    }
    return declared
}

function logGas(opLabel: string): string | undefined {
    const used = gasUsed[opLabel]
    gasUsed[opLabel] = -1n
    if (used >= 0n) {
        return '    const int gas::' + opLabel + ' = ' + used.toString() + ';'
    }
}

function logComputeGas(opLabels: string[]) {
    if (!muteLogComputeGas) {
        console.info(
            'Compute Gas:\n' +
                opLabels
                    .map(logGas)
                    .filter((el) => el != null)
                    .join('\n'),
        )
    }
}

function logUnknownGas() {
    if (!muteLogComputeGas) {
        for (const [key, value] of Object.entries(gasUsed)) {
            if (value >= 0n) {
                console.info('Unknown gas: ', key, value)
            }
        }
    }
}

function accumulateUsedGas(
    gas: Record<string, [bigint, BlockchainTransaction] | undefined>,
    txs: BlockchainTransaction[],
): Record<string, [bigint, BlockchainTransaction] | undefined> {
    for (const tx of txs) {
        const body = tx.inMessage?.body ?? Cell.EMPTY
        const code = body.beginParse().loadUint(32).toString()
        const used = extractUsedGas(tx)
        const prev = gas[code]
        if (prev == null || prev[0] < used) {
            gas[code] = [used, tx]
        }
    }
    return gas
}

function storeAverageGas(txs: BlockchainTransaction[]) {
    let sumDecideLoanRequests = 0n
    let sumProcessLoanRequests = 0n
    let sumRecoverStakes = 0n
    for (const tx of txs) {
        const body = tx.inMessage?.body ?? Cell.EMPTY
        const code = body.beginParse().loadUint(32)
        if (code === op.decideLoanRequests) {
            sumDecideLoanRequests += extractUsedGas(tx)
        } else if (code === op.processLoanRequests) {
            sumProcessLoanRequests += extractUsedGas(tx)
        } else if (code === op.recoverStakes) {
            sumRecoverStakes += extractUsedGas(tx)
        }
    }

    const averageDecideLoanRequests = BigInt(Math.ceil(Number(sumDecideLoanRequests) / count))
    const averageProcessLoanRequests = BigInt(Math.ceil(Number(sumProcessLoanRequests) / count))
    const averageRecoverStakes = BigInt(Math.ceil(Number(sumRecoverStakes) / count))

    recordGas('decide_loan_requests', averageDecideLoanRequests)
    recordGas('process_loan_requests', averageProcessLoanRequests)
    recordGas('recover_stakes', averageRecoverStakes)
}
