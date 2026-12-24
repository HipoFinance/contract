import { compile } from '@ton/blueprint'
import { Blockchain, BlockchainTransaction, SandboxContract, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, beginCell, contractAddress, fromNano, toNano } from '@ton/core'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
    bodyOp,
    createNewStakeMsg,
    createVset,
    emptyNewStakeMsg,
    getElector,
    setConfig,
    updateFeeConfig,
} from './helper'
import { config, op } from '../wrappers/common'
import { Loan, loanConfigToCell } from '../wrappers/Loan'
import {
    Treasury,
    ParticipationState,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Parent } from '../wrappers/Parent'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'

// docs/specs/2026-12-24-loan-messages-non-bounceable.md. An attacker deploys a Loan address early and lets its
// storage debt build past the freeze limit (0.1 GRAM). The treasury's stake and recovery messages to the Loan
// are non-bounceable, so the storage phase pays the debt out of the message, and the elector's bounceable answer
// always finds an active Loan. These tests run the real treasury flow against the live elector code.
const liveElectorCodeHash = '6217f872c99fafcb870f2c11a362f59339be95095f70d00b9cff2f6dcd69d3dd'
const day = 86400

describe('Loan freeze', () => {
    let electorCode: Cell
    let treasuryCode: Cell
    let parentCode: Cell
    let walletCode: Cell
    let collectionCode: Cell
    let billCode: Cell
    let mainLoanCode: Cell
    let blockchainLibs: Cell

    beforeAll(async () => {
        electorCode = Cell.fromBoc(readFileSync(join(__dirname, 'fixtures', 'elector-live-code.boc')))[0]
        expect(electorCode.hash().toString('hex')).toEqual(liveElectorCodeHash)
        treasuryCode = await compile('Treasury')
        parentCode = await compile('Parent')
        const mainWalletCode = await compile('Wallet')
        const mainCollectionCode = await compile('Collection')
        const mainBillCode = await compile('Bill')
        mainLoanCode = await compile('Loan')
        walletCode = exportLibCode(mainWalletCode)
        collectionCode = exportLibCode(mainCollectionCode)
        billCode = exportLibCode(mainBillCode)
        blockchainLibs = buildBlockchainLibraries([mainWalletCode, mainCollectionCode, mainBillCode, mainLoanCode])
    })

    interface Context {
        blockchain: Blockchain
        treasury: SandboxContract<Treasury>
        governor: SandboxContract<TreasuryContract>
        staker: SandboxContract<TreasuryContract>
        attacker: SandboxContract<TreasuryContract>
        fees: TreasuryFees
        electorAddress: Address
        loanCode: Cell // the code the treasury uses for the round: a library reference or the full code
        now: bigint // the time the round runs at
        electedFor: bigint
        participateSince: bigint
        currentRoundSince: bigint
        until1: bigint
    }

    // A treasury, parent and wallets created `daysEarly` days before the round, as an attacker's head start.
    async function setup(library: boolean, daysEarly: number): Promise<Context> {
        const now = BigInt(Math.floor(Date.now() / 1000))
        const blockchain = await Blockchain.create()
        blockchain.now = Number(now) - daysEarly * day
        blockchain.libs = blockchainLibs
        updateFeeConfig(blockchain)
        const loanCode = library ? exportLibCode(mainLoanCode) : mainLoanCode
        const halter = await blockchain.treasury('halter')
        const governor = await blockchain.treasury('governor')
        const staker = await blockchain.treasury('staker')
        const attacker = await blockchain.treasury('attacker')
        const treasury = blockchain.openContract(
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
        const parent = blockchain.openContract(
            Parent.createFromConfig(
                { totalTokens: 0n, treasury: treasury.address, walletCode, content: Cell.EMPTY },
                parentCode,
            ),
        )
        const deployer = await blockchain.treasury('deployer')
        await treasury.sendDeploy(deployer.getSender(), { value: '1' })
        await parent.sendDeploy(deployer.getSender(), { value: '1' })
        await treasury.sendSetParent(governor.getSender(), { value: '1', newParent: parent.address })
        const fees = await treasury.getTreasuryFees(0n)
        await treasury.sendWithdrawSurplus(governor.getSender(), { value: '10', destination: governor.address })

        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        return {
            blockchain,
            treasury,
            governor,
            staker,
            attacker,
            fees,
            electorAddress: getElector(blockchain),
            loanCode,
            now,
            electedFor,
            participateSince: times.participateSince,
            currentRoundSince: times.currentRoundSince,
            until1: now + electedFor,
        }
    }

    function loanInit(context: Context, borrower: Address): { code: Cell; data: Cell } {
        const init = Loan.createFromConfig(
            { treasury: context.treasury.address, borrower, roundSince: context.until1 },
            context.loanCode,
        ).init
        if (init == null) throw new Error('no init')
        return init
    }

    // The attack's preparation: deploy the Loan address with a top_up while it is early, let the time pass, and
    // poke it with a bounceable message, which freezes it into an uninit account that keeps its debt.
    async function prepare(context: Context, borrower: Address) {
        const { blockchain, attacker } = context
        const init = loanInit(context, borrower)
        const loan = contractAddress(-1, init)
        expect(loan.equals(await context.treasury.getLoanAddress(borrower, context.until1))).toBe(true)
        await attacker.send({
            to: loan,
            value: toNano('0.03'),
            bounce: false,
            init,
            body: beginCell().storeUint(op.topUp, 32).storeUint(0, 64).endCell(),
        })
        blockchain.now = Number(context.now)
        await attacker.send({ to: loan, value: toNano('0.01'), bounce: true, body: Cell.EMPTY })
        const account = await blockchain.getContract(loan)
        const due = account.account.account?.storageStats.duePayment ?? 0n
        console.log(
            `prepared ${loan.toString()}: ${account.accountState?.type ?? 'none'}, storage debt ${fromNano(due)} GRAM`,
        )
        expect(account.accountState?.type).toEqual('uninit')
        expect(due).toBeGreaterThan(toNano('0.1'))
        return loan
    }

    async function setElector(context: Context, credits?: Dictionary<bigint, bigint>, balance = toNano('1')) {
        await context.blockchain.setShardAccount(
            context.electorAddress,
            createShardAccount({
                workchain: -1,
                address: context.electorAddress,
                code: electorCode,
                data: electorConfigToCell({
                    currentElection: createElectionConfig({ electAt: context.until1 }),
                    credits,
                }),
                balance,
            }),
        )
    }

    // The current validators of the round, the staker's deposit, the elector and the borrower's request.
    async function request(context: Context, borrower: SandboxContract<TreasuryContract>, newStakeMsg: Cell) {
        const { blockchain, treasury, staker, fees, until1 } = context
        setConfig(blockchain, config.currentValidators, createVset(context.now, until1))
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })
        await setElector(context)
        await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (room for a seat fee of 5) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '5',
            maxStake: '0',
            newStakeMsg,
        })
    }

    function closeVset(context: Context) {
        const since2 = context.now - context.participateSince + context.currentRoundSince
        setConfig(context.blockchain, config.currentValidators, createVset(since2, since2 + context.electedFor))
        setConfig(context.blockchain, config.nextValidators, null)
    }

    function bouncedToElector(context: Context, transactions: BlockchainTransaction[]) {
        return transactions.filter(
            (tx) =>
                tx.inMessage?.info.type === 'internal' &&
                tx.inMessage.info.bounced &&
                tx.inMessage.info.dest.equals(context.electorAddress),
        )
    }

    function transactionsTo(transactions: BlockchainTransaction[], to: Address, opcode: number) {
        return transactions.filter(
            (tx) =>
                tx.inMessage?.info.type === 'internal' &&
                tx.inMessage.info.dest.equals(to) &&
                bodyOp(opcode)(tx.inMessage.body),
        )
    }

    function valueOf(tx: BlockchainTransaction | undefined): bigint {
        const info = tx?.inMessage?.info
        if (info?.type !== 'internal') throw new Error('not an internal message')
        return info.value.coins
    }

    // The Loan's account as it is, with a balance of its own choosing (its storage record is kept).
    async function setLoanBalance(context: Context, loan: Address, balance: bigint) {
        const { account: shardAccount } = await context.blockchain.getContract(loan)
        const account = shardAccount.account
        if (account == null) throw new Error('loan has no account')
        await context.blockchain.setShardAccount(loan, {
            ...shardAccount,
            account: {
                ...account,
                storage: { ...account.storage, balance: { ...account.storage.balance, coins: balance } },
            },
        })
    }

    // The elector holding `credit` for the loan, as after a round it won.
    async function creditElector(context: Context, loan: Address, credit: bigint) {
        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        credits.set(BigInt('0x' + loan.hash.toString('hex')), credit)
        await setElector(context, credits, credit + toNano('1'))
    }

    // Two vset changes, the hold released, and then finish_participation: the recovery.
    async function releaseVset(context: Context) {
        const { blockchain, treasury } = context
        setConfig(blockchain, config.currentValidators, createVset(0n, 1n))
        await treasury.sendVsetChanged({ roundSince: context.until1 })
        setConfig(blockchain, config.currentValidators, createVset(1n, 2n))
        await treasury.sendVsetChanged({ roundSince: context.until1 })
        await releaseHold(context)
    }

    async function releaseHold(context: Context) {
        const state = await context.treasury.getTreasuryState()
        const participation = state.participations.get(context.until1) ?? {}
        participation.stakeHeldUntil = 0n
        state.participations.set(context.until1, participation)
        await context.blockchain.setShardAccount(
            context.treasury.address,
            createShardAccount({
                workchain: 0,
                address: context.treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(state),
                balance: await context.treasury.getBalance(),
            }),
        )
    }

    // A borrower that wins a loan with a stake signature the elector rejects, with a Loan prepared `days` early.
    async function badSignatureRound(library: boolean, days: number) {
        const context = await setup(library, days)
        const borrower = await context.blockchain.treasury('borrower')
        const loan = await prepare(context, borrower.address)
        await request(context, borrower, emptyNewStakeMsg)
        closeVset(context)
        const treasuryBefore = await context.treasury.getBalance()
        const electorWas = (await context.blockchain.getContract(context.electorAddress)).balance
        const result = await context.treasury.sendParticipateInElection({ roundSince: context.until1 })
        const electorNow = (await context.blockchain.getContract(context.electorAddress)).balance
        const treasuryAfter = await context.treasury.getBalance()
        const state = await context.treasury.getTreasuryState()
        const staked = transactionsTo(result.transactions, context.electorAddress, op.newStake)
        const rejected = transactionsTo(result.transactions, loan, op.newStakeError)
        console.log(
            `stake to the elector ${fromNano(valueOf(staked[0]))}, rejected back ${fromNano(valueOf(rejected[0]))}; ` +
                `elector balance change ${fromNano(electorNow - electorWas)}; ` +
                `treasury balance ${fromNano(treasuryBefore)} -> ${fromNano(treasuryAfter)}`,
        )
        expect(staked).toHaveLength(1)
        expect(rejected).toHaveLength(1)
        // the elector rejected the stake and sent it all back; no bounced message reaches it
        expect(bouncedToElector(context, result.transactions)).toHaveLength(0)
        expect(electorNow - electorWas).toBeLessThan(toNano('0.5'))
        expect(electorNow - electorWas).toBeGreaterThan(-toNano('0.5'))
        expect((await context.blockchain.getContract(loan)).accountState?.type).toEqual('active')
        // the loan relayed the stake to the treasury, which settled it as an instant rejection
        expect(result.transactions).toHaveTransaction({
            from: loan,
            to: context.treasury.address,
            body: bodyOp(op.recoverStakeResult),
            success: true,
        })
        expect(state.participations.size).toEqual(0)
        expect(treasuryAfter).toBeGreaterThan(toNano('700000'))
        expect(treasuryAfter).toBeLessThan(toNano('700012'))
        return result
    }

    it('should return the stake of a bad signature to the treasury with a full-code Loan prepared for 8 days', async () => {
        await badSignatureRound(false, 8)
    })

    it('should return the stake of a bad signature to the treasury with a library-code Loan prepared for 40 days', async () => {
        await badSignatureRound(true, 40)
    })

    it('should not freeze the Loan of an honest borrower that an outsider prepared', async () => {
        const context = await setup(false, 8)
        const { blockchain, treasury, electorAddress } = context
        const borrower = await blockchain.treasury('borrower')
        const loan = await prepare(context, borrower.address)
        await request(context, borrower, await createNewStakeMsg(loan, context.until1))
        closeVset(context)
        const result = await treasury.sendParticipateInElection({ roundSince: context.until1 })
        const staked = transactionsTo(result.transactions, electorAddress, op.newStake)
        expect(staked).toHaveLength(1)
        expect(result.transactions).toHaveTransaction({
            from: electorAddress,
            to: loan,
            value: toNano('1'),
            body: bodyOp(op.newStakeOk),
            success: true,
        })
        expect(bouncedToElector(context, result.transactions)).toHaveLength(0)
        const account = await blockchain.getContract(loan)
        console.log(
            `loan after the confirmation: ${account.accountState?.type ?? 'none'}, balance ${fromNano(account.balance)}`,
        )
        expect(account.accountState?.type).toEqual('active')
        expect(account.account.account?.storageStats.duePayment ?? 0n).toEqual(0n)

        // the elector returns the stake with a reward; the round recovers in full
        const credit = valueOf(staked[0]) + toNano('60')
        await creditElector(context, loan, credit)
        await releaseVset(context)
        const finish = await treasury.sendFinishParticipation({ roundSince: context.until1 })
        expect(finish.transactions).toHaveTransaction({
            from: electorAddress,
            to: loan,
            body: bodyOp(op.recoverStakeOk),
            success: true,
        })
        const result2 = transactionsTo(finish.transactions, treasury.address, op.recoverStakeResult)
        expect(result2).toHaveLength(1)
        expect(valueOf(result2[0])).toBeGreaterThan(credit)
        expect(finish.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower.address,
            body: bodyOp(op.loanResult),
            success: true,
        })
        const state = await treasury.getTreasuryState()
        console.log(
            `recovered: credit ${fromNano(credit)}, answer ${fromNano(valueOf(result2[0]))}, total coins ${fromNano(state.totalCoins)}`,
        )
        expect(state.participations.size).toEqual(0)
        expect(state.totalCoins).toBeGreaterThan(toNano('700010') + toNano('30'))
    })

    it('should pay the debt of a Loan left with no balance when the treasury asks for the stake back', async () => {
        const context = await setup(false, 0)
        const { blockchain, treasury, electorAddress } = context
        const borrower = await blockchain.treasury('borrower')
        const loan = await treasury.getLoanAddress(borrower.address, context.until1)
        await request(context, borrower, await createNewStakeMsg(loan, context.until1))
        closeVset(context)
        const participate = await treasury.sendParticipateInElection({ roundSince: context.until1 })
        const staked = transactionsTo(participate.transactions, electorAddress, op.newStake)
        expect(staked).toHaveLength(1)

        // no balance, and 5 days pass: a bounceable poke records the debt, below the freeze limit
        await setLoanBalance(context, loan, 0n)
        blockchain.now = Number(context.now) + 5 * day
        const poker = await blockchain.treasury('poker')
        await poker.send({ to: loan, value: toNano('0.001'), bounce: true, body: Cell.EMPTY })
        const before = await blockchain.getContract(loan)
        const debt = before.account.account?.storageStats.duePayment ?? 0n
        console.log(
            `loan with no balance after 5 days: ${before.accountState?.type ?? 'none'}, storage debt ${fromNano(debt)}`,
        )
        expect(before.accountState?.type).toEqual('active')
        expect(debt).toBeGreaterThan(toNano('0.05'))
        expect(debt).toBeLessThan(toNano('0.1'))

        const credit = valueOf(staked[0]) + toNano('60')
        await creditElector(context, loan, credit)
        await releaseVset(context)
        const finish = await treasury.sendFinishParticipation({ roundSince: context.until1 })
        const pull = transactionsTo(finish.transactions, loan, op.proxyRecoverStake)
        expect(pull).toHaveLength(1)
        const description = pull[0].description
        if (description.type !== 'generic') throw new Error('not a generic transaction')
        const paid = description.storagePhase?.storageFeesCollected ?? 0n
        console.log(
            `proxy_recover_stake: storage collected ${fromNano(paid)}, due left ${fromNano(description.storagePhase?.storageFeesDue ?? 0n)}`,
        )
        expect(paid).toBeGreaterThanOrEqual(debt)
        expect(description.storagePhase?.storageFeesDue ?? 0n).toEqual(0n)
        expect(description.aborted).toBe(false)
        const after = await blockchain.getContract(loan)
        expect(after.account.account?.storageStats.duePayment ?? 0n).toEqual(0n)
        expect(finish.transactions).toHaveTransaction({
            from: electorAddress,
            to: loan,
            body: bodyOp(op.recoverStakeOk),
            success: true,
        })
        expect(transactionsTo(finish.transactions, treasury.address, op.recoverStakeResult)).toHaveLength(1)
        const state = await treasury.getTreasuryState()
        expect(state.participations.size).toEqual(0)
    })

    it('should pay the debt of a Loan past the freeze limit when the governor pulls it in held', async () => {
        const context = await setup(false, 0)
        const { blockchain, treasury, governor, electorAddress } = context
        const borrower = await blockchain.treasury('borrower')
        const loan = await treasury.getLoanAddress(borrower.address, context.until1)
        await request(context, borrower, await createNewStakeMsg(loan, context.until1))
        closeVset(context)
        const participate = await treasury.sendParticipateInElection({ roundSince: context.until1 })
        const staked = transactionsTo(participate.transactions, electorAddress, op.newStake)
        expect(staked).toHaveLength(1)

        // no balance, and 8 days pass with nothing touching the Loan: its next storage phase owes more than the
        // freeze limit, so a bounceable pull would freeze it and bounce
        await setLoanBalance(context, loan, 0n)
        blockchain.now = Number(context.now) + 8 * day
        const credit = valueOf(staked[0]) + toNano('60')
        await creditElector(context, loan, credit)
        await releaseVset(context)
        // a third vset change, so the round's vset is neither the current nor the previous one
        setConfig(blockchain, config.currentValidators, createVset(2n, 3n))
        setConfig(blockchain, 32n, createVset(3n, 4n))
        expect((await treasury.getParticipation(context.until1)).state).toEqual(ParticipationState.Held)

        const pull = await treasury.sendSendMessageToLoan(governor.getSender(), {
            value: '1',
            borrower: borrower.address,
            roundSince: context.until1,
            message: beginCell().storeUint(op.proxyRecoverStake, 32).storeUint(7, 64).endCell(),
        })
        const toLoan = transactionsTo(pull.transactions, loan, op.proxyRecoverStake)
        expect(toLoan).toHaveLength(1)
        const description = toLoan[0].description
        if (description.type !== 'generic') throw new Error('not a generic transaction')
        const paid = description.storagePhase?.storageFeesCollected ?? 0n
        console.log(
            `governor pull: storage collected ${fromNano(paid)}, status change ${description.storagePhase?.statusChange ?? 'none'}`,
        )
        expect(paid).toBeGreaterThan(toNano('0.1'))
        expect(description.storagePhase?.storageFeesDue ?? 0n).toEqual(0n)
        expect(description.storagePhase?.statusChange).toEqual('unchanged')
        expect(description.aborted).toBe(false)
        expect((await blockchain.getContract(loan)).accountState?.type).toEqual('active')
        expect(pull.transactions).toHaveTransaction({
            from: electorAddress,
            to: loan,
            body: bodyOp(op.recoverStakeOk),
            success: true,
        })
        expect(bouncedToElector(context, pull.transactions)).toHaveLength(0)
        const answers = transactionsTo(pull.transactions, treasury.address, op.recoverStakeResult)
        expect(answers).toHaveLength(1)
        expect(valueOf(answers[0])).toBeGreaterThan(credit)
        const state = await treasury.getTreasuryState()
        expect(state.participations.size).toEqual(0)
        expect(state.totalCoins).toBeGreaterThan(toNano('700010') + toNano('30'))
    })

    it('should settle a Loan whose first compute failed as an instant rejection after the governor pulls it in held', async () => {
        const context = await setup(false, 0)
        const { blockchain, treasury, governor, electorAddress } = context
        const borrower = await blockchain.treasury('borrower')
        const loan = await treasury.getLoanAddress(borrower.address, context.until1)
        await request(context, borrower, emptyNewStakeMsg)
        closeVset(context)
        const treasuryBefore = await treasury.getBalance()

        // run the participation step by step, and drop the treasury's proxy_new_stake to the Loan
        let carried = 0n
        const iterator = await blockchain.sendMessageIter(
            {
                info: { type: 'external-in', dest: treasury.address, importFee: 0n },
                body: beginCell()
                    .storeUint(op.participateInElection, 32)
                    .storeUint(0, 64)
                    .storeUint(context.until1, 32)
                    .endCell(),
            },
            { allowParallel: true },
        )
        let dropped = false
        for await (const tx of iterator) {
            const toLoan = [...tx.outMessages.values()].find(
                (out) => out.info.type === 'internal' && out.info.dest.equals(loan),
            )
            if (toLoan?.info.type === 'internal') {
                carried = toLoan.info.value.coins
                dropped = true
                break
            }
        }
        expect(dropped).toBe(true)
        console.log(`dropped proxy_new_stake carried ${fromNano(carried)}`)
        // the Loan as a failed first compute leaves it: deployed with its initial data, holding what arrived
        await blockchain.setShardAccount(
            loan,
            createShardAccount({
                workchain: -1,
                address: loan,
                code: context.loanCode,
                data: loanConfigToCell({
                    treasury: treasury.address,
                    borrower: borrower.address,
                    roundSince: context.until1,
                }),
                balance: carried,
            }),
        )
        await releaseVset(context)
        // a third vset change, so the round's vset is neither the current nor the previous one
        setConfig(blockchain, config.currentValidators, createVset(2n, 3n))
        setConfig(blockchain, 32n, createVset(3n, 4n))
        // the round is held: no finish_participation has run, so the repaired answer settles at once
        expect((await treasury.getParticipation(context.until1)).state).toEqual(ParticipationState.Held)

        const pull = await treasury.sendSendMessageToLoan(governor.getSender(), {
            value: '1',
            borrower: borrower.address,
            roundSince: context.until1,
            message: beginCell().storeUint(op.proxyNewStake, 32).storeUint(7, 64).storeRef(emptyNewStakeMsg).endCell(),
        })
        expect(pull.transactions).toHaveTransaction({
            from: electorAddress,
            to: loan,
            body: bodyOp(op.newStakeError),
            success: true,
        })
        const answers = transactionsTo(pull.transactions, treasury.address, op.recoverStakeResult)
        expect(answers).toHaveLength(1)
        expect(valueOf(answers[0])).toBeGreaterThan(carried)
        expect(bouncedToElector(context, pull.transactions)).toHaveLength(0)
        const state = await treasury.getTreasuryState()
        const treasuryAfter = await treasury.getBalance()
        console.log(
            `relayed ${fromNano(valueOf(answers[0]))}; treasury balance ${fromNano(treasuryBefore)} -> ${fromNano(treasuryAfter)}`,
        )
        expect(state.participations.size).toEqual(0)
        expect(treasuryAfter).toBeGreaterThan(toNano('700000'))
        expect((await blockchain.getContract(loan)).balance).toEqual(0n)
    })
})
