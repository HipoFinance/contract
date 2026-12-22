import { compile } from '@ton/blueprint'
import { burnerAddress } from '../wrappers/burner'
import { Blockchain, SandboxContract, SendMessageResult, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, toNano } from '@ton/core'
import {
    bodyOp,
    createNewStakeMsg,
    createVset,
    getElector,
    logTotalFees,
    accumulateFees,
    measuredRatesForFloor,
    setConfig,
    updateFeeConfig,
} from './helper'
import { config, op } from '../wrappers/common'
import {
    ParticipationState,
    Request,
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Parent } from '../wrappers/Parent'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'

describe('Accrual Price', () => {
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
                    rewardShare: 1799n,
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

    const burner = burnerAddress()
    const idOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'))

    // Seeds both measured rates, written into storage, with the rate whose pool floor is `rate` per GRAM lent:
    // the floor follows the measured rates.
    async function setPoolFloorRate(rate: bigint) {
        const state = await treasury.getTreasuryState()
        Object.assign(state, measuredRatesForFloor(rate))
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
    }

    interface Bid {
        name: string
        loan: string
        minPayment: string
        collateral: string
    }
    // the chain's clock when a test pins it, the wall clock otherwise
    const nowSec = () => BigInt(blockchain.now ?? Math.floor(Date.now() / 1000))

    // Deposits 700000 and sets up the round every test here bids into.
    async function openRound() {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = nowSec()
        const until1 = since1 + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since1, until1))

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
        return { times, electedFor, until1 }
    }

    // Sends the bids and runs the election; returns what each borrower was staked with.
    async function stake(round: Awaited<ReturnType<typeof openRound>>, bids: Bid[]) {
        const borrowers = new Map<string, SandboxContract<TreasuryContract>>()
        const loans = new Map<string, Address>()
        for (const bid of bids) {
            const borrower = await blockchain.treasury(bid.name)
            const loan = await treasury.getLoanAddress(borrower.address, round.until1)
            borrowers.set(bid.name, borrower)
            loans.set(bid.name, loan)
            await treasury.sendRequestLoanV2(borrower.getSender(), {
                value: toNano(bid.collateral) + fees.requestLoanFee,
                roundSince: round.until1,
                loanAmount: bid.loan,
                seatFee: bid.minPayment,
                maxStake: '0',
                newStakeMsg: await createNewStakeMsg(loan, round.until1),
            })
        }

        const since2 = nowSec() - round.times.participateSince + round.times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(since2, since2 + round.electedFor))
        setConfig(blockchain, config.nextValidators, null)
        const result = await treasury.sendParticipateInElection({ roundSince: round.until1 })

        const participation = await treasury.getParticipation(round.until1)
        const staked = new Map<string, Request>()
        for (const [name, borrower] of borrowers) {
            const request = participation.staked?.get(idOf(borrower.address))
            if (request != null) staked.set(name, request)
        }
        return { result, borrowers, loans, staked }
    }

    // Has the elector pay each loan back what it staked plus `reward`, then settles the round.
    async function recover(until1: bigint, loans: Map<string, Address>, staked: Map<string, Request>, reward: string) {
        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        let total = 0n
        for (const [name, loan] of loans) {
            const s = staked.get(name)
            if (s == null) continue
            const credit = s.loanAmount + s.accrueAmount + s.stakeAmount + toNano(reward)
            credits.set(idOf(loan), credit)
            total += credit
        }
        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }), credits }),
                balance: total + toNano('1'),
            }),
        )

        setConfig(blockchain, config.currentValidators, createVset(0n, 1n))
        await treasury.sendVsetChanged({ roundSince: until1 })
        setConfig(blockchain, config.currentValidators, createVset(1n, 2n))
        await treasury.sendVsetChanged({ roundSince: until1 })

        const state = await treasury.getTreasuryState()
        const participation = state.participations.get(until1) ?? {}
        participation.stakeHeldUntil = 0n
        state.participations.set(until1, participation)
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

        const before = await treasury.getTreasuryState()
        const result = await treasury.sendFinishParticipation({ roundSince: until1 })
        const after = await treasury.getTreasuryState()
        accumulateFees(result.transactions)
        return { result, before, after }
    }

    // what `to` received in this trace, in nano
    function paidTo(result: SendMessageResult, to: Address): bigint {
        const tx = result.transactions.find(
            (t) => t.inMessage?.info.type === 'internal' && t.inMessage.info.dest.toString() === to.toString(),
        )
        return tx?.inMessage?.info.type === 'internal' ? tx.inMessage.info.value.coins : 0n
    }
    // a value the test knows is there; fails the test rather than asserting it with `!`
    function must<T>(value: T | undefined): T {
        if (value === undefined) throw new Error('expected a value')
        return value
    }

    // Since the seat fee auction (docs/specs/2026-12-09-seat-fee-auction.md) a bid carries two amounts:
    // m, the pool floor snapshotted at the pool floor rate, and F, the seat fee it offers. Since the
    // share-only top-up (docs/specs/2026-12-12-leftover-top-up-share-only.md) neither is scaled to the
    // top-up: the top-up owes the pool its share of the reward and nothing else.
    it('should leave the pool floor and the seat fee as bid when the loan accrues', async () => {
        // m = 60 GRAM on 300,000 and 70 GRAM on 350,000
        await setPoolFloorRate(200000n)
        const round = await openRound()
        const { result, staked } = await stake(round, [
            { name: 'priced', loan: '300000', minPayment: '60', collateral: '400' },
            { name: 'free', loan: '350000', minPayment: '0', collateral: '400' },
        ])

        const priced = must(staked.get('priced'))
        const free = must(staked.get('free'))
        // both fit in 700000, so the ~50000 left over is spread 6:7 between them, as it always was
        expect(priced.accrueAmount).toBeGreaterThan(toNano('20000'))
        expect(free.accrueAmount).toBeGreaterThan(toNano('20000'))
        expect(priced.accrueAmount * 350000n - free.accrueAmount * 300000n).toBeLessThan(toNano('1') * 350000n)
        expect(priced.accrueAmount * 350000n - free.accrueAmount * 300000n).toBeGreaterThan(-toNano('1') * 350000n)

        // the pool floor and the seat fee stay what they are on the loan
        expect(priced.seatFee).toEqual(toNano('60'))
        expect(priced.minPayment).toBeBetween('60', '60.001')
        expect(free.minPayment).toBeBetween('70', '70.001')
        // a zero seat fee stays zero
        expect(free.seatFee).toEqual(0n)

        // and the loan log reports the pool floor as stored
        const logged = result.externals
            .map((e) => e.body.beginParse())
            .map((s) => {
                s.loadUint(32)
                const minPayment = s.loadCoins()
                s.loadUint(16)
                const loanAmount = s.loadCoins()
                return { minPayment, loanAmount }
            })
            .find((l) => l.loanAmount === toNano('300000'))
        expect(logged?.minPayment).toEqual(priced.minPayment)
    })

    it('should leave the seat fee and the pool floor as bid when nothing accrues', async () => {
        await setPoolFloorRate(200000n)
        // time is pinned so both runs pay identical storage fees and see an identical pool
        const now = Math.floor(Date.now() / 1000)
        blockchain.now = now
        const round = await openRound()
        const before = blockchain.snapshot()

        // learn exactly what the pool lends a lone borrower, then ask for all of it from the same state; the
        // loan is above half the pool, so A <= L does not stop it taking everything
        const probe = await stake(round, [{ name: 'borrower', loan: '360000', minPayment: '400', collateral: '2000' }])
        const probed = must(probe.staked.get('borrower'))
        const whole = probed.loanAmount + probed.accrueAmount
        expect(probed.accrueAmount).toBeGreaterThan(toNano('339000'))
        await blockchain.loadFrom(before)
        // the snapshot restores accounts, not the network config the probe's election advanced
        setConfig(blockchain, config.currentValidators, createVset(round.until1 - round.electedFor, round.until1))
        blockchain.now = now

        const { staked } = await stake(round, [
            { name: 'borrower', loan: (Number(whole) / 1e9).toFixed(9), minPayment: '400', collateral: '2000' },
        ])
        const request = must(staked.get('borrower'))
        expect(request.loanAmount).toEqual(whole)
        expect(request.accrueAmount).toEqual(0n)
        expect(request.seatFee).toEqual(toNano('400'))
        const floor = (200000n * whole + 999_999_999n) / 1_000_000_000n
        expect(request.minPayment).toBeBetween(floor, floor + toNano('0.001'))
    })

    it('should waive the pool floor of a fully charged elected loan whose reward falls short of it', async () => {
        // A lone 300000 loan with a pool floor of 400, which its top-up leaves as it is. Its reward of ~300 is
        // under the floor, but the loan is elected and its answer is fully charged (no other loan to compare
        // with), so the pool takes its share of the reward and the collateral is not touched for the floor.
        await setPoolFloorRate(1333334n)
        const round = await openRound()
        const { borrowers, loans, staked } = await stake(round, [
            { name: 'borrower', loan: '300000', minPayment: '0', collateral: '1100' },
        ])
        const request = must(staked.get('borrower'))
        const floor = request.minPayment
        expect(floor).toBeBetween('400', '400.001')

        const { result, before, after } = await recover(round.until1, loans, staked, '300')

        // the pool books nine tenths of the floor, less the governance fee: its share of the reward is lower
        const booked = after.totalCoins - before.totalCoins
        // nine tenths of the floor, net of the governance fee: a waived answer is bounded below by it
        const take = (floor * 9n + 9n) / 10n
        expect(booked).toEqual(take - (take * 4096n) / 65535n)
        // the borrower gets back collateral + reward - the pool's take of nine tenths of the floor (360), which is
        // above the floor less nothing: 40 GRAM more than a full floor would have left it
        const back = paidTo(result, must(borrowers.get('borrower')).address)
        expect(back).toBeGreaterThan(request.stakeAmount + toNano('300') - floor + toNano('39'))
        expect(back).toBeLessThan(request.stakeAmount + toNano('301'))
        expect(after.totalBorrowersStake).toEqual(0n)
    })

    it('should collect at most what a punished loan brings back, and still settle the round', async () => {
        // The same 400 promise, and the elector keeps 800 of the stake: ~300 comes back above the loan.
        // Unbounded, the borrower's balance would go negative and store_coins would throw, wedging the
        // round. The collateral covers the promise, so only a punishment gets here.
        await treasury.sendSetBorrowerFee(governor.getSender(), { value: '0.1', newBorrowerFee: 32767n })
        await setPoolFloorRate(1333334n)
        const round = await openRound()
        const { borrowers, loans, staked } = await stake(round, [
            { name: 'borrower', loan: '300000', minPayment: '0', collateral: '1100' },
        ])
        const request = must(staked.get('borrower'))
        expect(request.minPayment).toBeBetween('400', '400.001')

        const { result, before, after } = await recover(round.until1, loans, staked, '-800')

        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.recoverStakeResult), success: true })
        // nothing is left for the borrower, and the burner is paid from what is left -- nothing
        expect(result.transactions).not.toHaveTransaction({ to: must(borrowers.get('borrower')).address })
        expect(paidTo(result, burner)).toEqual(0n)
        // the pool collects everything that came back above the loan, less the governance fee
        const collected = after.totalCoins - before.totalCoins
        // (1100 - 800 + ~0.85) * (1 - 4096/65535); the 0.85 is the harness's, as in the test above
        expect(collected).toBeBetween('281.9', '282.2')
        expect(after.totalBorrowersStake).toEqual(0n)
        expect(after.participations.get(round.until1)?.state).not.toEqual(ParticipationState.Recovering)
    })
})
