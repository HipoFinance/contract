import { compile } from '@ton/blueprint'
import { Blockchain, SandboxContract, SendMessageResult, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, beginCell, toNano } from '@ton/core'
import { bodyOp, createNewStakeMsg, createVset, getElector, logTotalFees, setConfig, updateFeeConfig } from './helper'
import { config, op } from '../wrappers/common'
import {
    Request,
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
} from '../wrappers/Treasury'
import { createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Parent } from '../wrappers/Parent'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'

describe('Auction Floors', () => {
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
        // config 17's max_stake at 305,000 GRAM makes the stake ceiling T 305,000, so that a cap of
        // 310,000 or more stays a cap of the borrower's own instead of being raised to T
        setConfig(
            blockchain,
            17n,
            beginCell()
                .storeCoins(toNano('300000'))
                .storeCoins(toNano('305000'))
                .storeCoins(toNano('75000000'))
                .storeUint(294912, 32)
                .endCell(),
        )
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

    const idOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'))

    interface Bid {
        name: string
        loan: string
        minPayment: string
        collateral: string
        maxStake?: string
    }
    // the chain's clock when a test pins it, the wall clock otherwise
    const nowSec = () => BigInt(blockchain.now ?? Math.floor(Date.now() / 1000))

    // Deposits `deposit` (700000 unless a test needs room for more loans; config 17's min_stake keeps a
    // loan at 300000 or more) and sets up the round the test bids into.
    async function openRound(deposit = '700000') {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = nowSec()
        const until1 = since1 + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since1, until1))

        // a sandbox treasury starts with 1,000,000; give this one enough for the larger pools
        const staker = await blockchain.treasury('staker', { balance: toNano(deposit) + toNano('10') })
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano(deposit) + fees.depositCoinsFee })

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
                maxStake: bid.maxStake ?? '0',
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

    // a value the test knows is there; fails the test rather than asserting it with `!`
    function must<T>(value: T | undefined): T {
        if (value === undefined) throw new Error('expected a value')
        return value
    }

    // set_loan_limits (governor only). A change of either limit lands only outside the fee-change window, so the
    // helper makes the current validator set start just now: participate_since of the round is hours away, and
    // the call lands. The config is put back after.
    async function setLimits(minRequestStake: bigint, maxStakeLimit: bigint) {
        const saved = blockchain.config
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(nowSec() - 100n, nowSec() - 100n + electedFor))
        try {
            const result = await treasury.sendSetLoanLimits(governor.getSender(), {
                value: '1',
                minLoan: minRequestStake,
                maxStakeLimit,
            })
            expect(result.transactions).toHaveTransaction({
                from: governor.address,
                to: treasury.address,
                body: bodyOp(op.setLoanLimits),
                success: true,
            })
            return result
        } finally {
            blockchain.setConfig(saved)
        }
    }

    // The pool floor follows the measured rates: the governor seeds them the way the upgrade run-book does.
    async function seedRates(lastMeasuredRate: bigint, previousMeasuredRate: bigint) {
        const result = await treasury.sendSetDepositPricing(governor.getSender(), {
            value: '1',
            rates: { lastMeasuredRate, previousMeasuredRate },
        })
        expect(result.transactions).toHaveTransaction({ to: treasury.address, success: true })
    }

    // One request, straight to request_loan, for the refusal tests.
    async function requestOnce(
        round: Awaited<ReturnType<typeof openRound>>,
        name: string,
        bid: { loan: string; minPayment: string; collateral: string; maxStake?: string },
    ) {
        const borrower = await blockchain.treasury(name)
        const loan = await treasury.getLoanAddress(borrower.address, round.until1)
        const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano(bid.collateral) + fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: bid.loan,
            seatFee: bid.minPayment,
            maxStake: bid.maxStake ?? '0',
            newStakeMsg: await createNewStakeMsg(loan, round.until1),
        })
        return { borrower, result }
    }

    function expectRefused(result: SendMessageResult, borrower: Address, exitCode: number) {
        expect(result.transactions).toHaveTransaction({
            from: borrower,
            to: treasury.address,
            body: bodyOp(op.requestLoanV2),
            success: false,
            exitCode,
        })
        expect(result.transactions).toHaveTransaction({ from: treasury.address, to: borrower, inMessageBounced: true })
    }

    it('should start with the pool floor at 0 and let only the governor set the limits', async () => {
        const state = await treasury.getTreasuryState()
        // an empty history gives a pool floor of 0 (index 34)
        expect([state.poolFloorRate, state.minRequestStake, state.maxStakeLimit]).toEqual([0n, 300000n, 0n])

        const stranger = await blockchain.treasury('stranger')
        for (const via of [stranger, halter]) {
            const denied = await treasury.sendSetLoanLimits(via.getSender(), {
                value: '1',
                minLoan: 1n,
                maxStakeLimit: 0n,
            })
            expect(denied.transactions).toHaveTransaction({
                to: treasury.address,
                body: bodyOp(op.setLoanLimits),
                success: false,
                exitCode: 103, // err::access_denied
            })
        }

        await setLimits(800000n, 0n)
        const after = await treasury.getTreasuryState()
        expect([after.poolFloorRate, after.minRequestStake, after.maxStakeLimit]).toEqual([0n, 800000n, 0n])
        // the rest of the extension is untouched
        expect([after.rewardShare, after.governanceFee, after.borrowerFee]).toEqual([
            state.rewardShare,
            state.governanceFee,
            state.borrowerFee,
        ])

        // the largest values the fields hold round-trip
        await setLimits((1n << 32n) - 1n, 0n)
        const max = await treasury.getTreasuryState()
        expect([max.minRequestStake, max.maxStakeLimit]).toEqual([(1n << 32n) - 1n, 0n])
    })

    it('should refuse a maximum under 1.1 times the minimum, a minimum of 0 and a stake ceiling too low', async () => {
        for (const [minLoan, maxStakeLimit] of [
            [800000n, 799999n],
            [800000n, 1n],
            [0n, 0n],
            [750n, 0n],
        ]) {
            const refused = await treasury.sendSetLoanLimits(governor.getSender(), {
                value: '1',
                minLoan,
                maxStakeLimit,
            })
            expect(refused.transactions).toHaveTransaction({
                to: treasury.address,
                body: bodyOp(op.setLoanLimits),
                success: false,
                exitCode: 109, // err::invalid_parameters
            })
        }
        await setLimits(800000n, 0n)
    })

    // The pool floor is worked out from the measured rates (docs/specs/2026-12-16-recovery-retry-and-governance-
    // guards.md, Decision 13): it no longer refuses a bid, it sets the min_payment the bid owes the pool.
    // SeatAuction.spec.ts tests the collateral it needs to the nanoGRAM.
    it('should snapshot the floor from the measured rates into a bid as min_payment, 0 with none', async () => {
        const round = await openRound()
        // empty history: the floor is 0, and a bid paying nothing owes nothing
        const free = await requestOnce(round, 'free', { loan: '300000', minPayment: '0', collateral: '102' })
        expect(free.result.transactions).toHaveTransaction({ body: bodyOp(op.requestLoanV2), success: true })
        expect((await treasury.getLoanRequest(round.until1, free.borrower.address)).minPayment).toEqual(0n)

        // the higher of the two rates counts, the borrower's reward share comes off: muldivc(max(last, previous) *
        // loan_amount, 65535 - reward_share, 65535 * 10^9), and index 34 is the rate part, rounded up
        await seedRates(628060n, 632675n)
        const state = await treasury.getTreasuryState()
        expect(state.poolFloorRate).toEqual((632675n * (65535n - 1799n) + 65534n) / 65535n)
        const floored = await requestOnce(round, 'floored', { loan: '300000', minPayment: '0', collateral: '1000' })
        expect(floored.result.transactions).toHaveTransaction({ body: bodyOp(op.requestLoanV2), success: true })
        const m = ((state.poolFloorRate ?? 0n) * toNano('300000') + 999_999_999n) / 1_000_000_000n
        expect((await treasury.getLoanRequest(round.until1, floored.borrower.address)).minPayment).toEqual(m)
        // a reader that sizes collateral from index 34 gets at least the contract's floor
        expect((state.poolFloorRate ?? 0n) * toNano('300000') + 999_999_999n).toBeGreaterThanOrEqual(m * 1_000_000_000n)

        // swapping the two rates changes nothing
        await seedRates(632675n, 628060n)
        const swapped = await treasury.getTreasuryState()
        expect(swapped.poolFloorRate).toEqual(state.poolFloorRate)
    })

    it('should refuse a loan below the minimum loan, and accept one at it', async () => {
        const round = await openRound()
        await setLimits(300001n, 0n)
        const short = await requestOnce(round, 'short', {
            loan: '300000.999999999',
            minPayment: '400',
            collateral: '501',
        })
        expectRefused(short.result, short.borrower.address, 102) // err::insufficient_funds
        const ok = await requestOnce(round, 'ok', { loan: '300001', minPayment: '400', collateral: '501' })
        expect(ok.result.transactions).toHaveTransaction({ body: bodyOp(op.requestLoanV2), success: true })
    })

    it('should raise a cap below the stake ceiling to it, and leave a higher cap and no cap alone', async () => {
        // T is config 17's max_stake here, 305,000 GRAM (see beforeEach)
        const round = await openRound()
        const low = await requestOnce(round, 'low', {
            loan: '300000',
            minPayment: '400',
            collateral: '501',
            maxStake: '300501',
        })
        const high = await requestOnce(round, 'high', {
            loan: '300000',
            minPayment: '400',
            collateral: '501',
            maxStake: '500000',
        })
        const none = await requestOnce(round, 'none', { loan: '300000', minPayment: '400', collateral: '501' })
        for (const r of [low, high, none]) {
            expect(r.result.transactions).toHaveTransaction({ body: bodyOp(op.requestLoanV2), success: true })
        }
        expect((await treasury.getLoanRequest(round.until1, low.borrower.address)).maxStake).toEqual(toNano('305000'))
        expect((await treasury.getLoanRequest(round.until1, high.borrower.address)).maxStake).toEqual(toNano('500000'))
        expect((await treasury.getLoanRequest(round.until1, none.borrower.address)).maxStake).toEqual(0n)

        // a cap that would be refused as below the loan and collateral is judged after the raise
        const raised = await requestOnce(round, 'raised', {
            loan: '300000',
            minPayment: '400',
            collateral: '501',
            maxStake: '1',
        })
        expect(raised.result.transactions).toHaveTransaction({ body: bodyOp(op.requestLoanV2), success: true })
        expect((await treasury.getLoanRequest(round.until1, raised.borrower.address)).maxStake).toEqual(
            toNano('305000'),
        )
    })

    // Since the share-only top-up (docs/specs/2026-12-12-leftover-top-up-share-only.md) a top-up is
    // bounded by the stake ceiling T and by the loan itself (A <= L), and a cap of the borrower's own is
    // never below T, so it never binds. The tests below widen T to 1,350,000 (L_min 300,000 x 4.5) with
    // config 17's max_stake, so that the large loans hit T and the small ones A <= L.
    function widenCeiling() {
        setConfig(
            blockchain,
            17n,
            beginCell()
                .storeCoins(toNano('300000'))
                .storeCoins(toNano('10000000'))
                .storeCoins(toNano('75000000'))
                .storeUint(294912, 32)
                .endCell(),
        )
    }
    const T = toNano('1350000')

    it('should hand what a loan cannot take under T to the loan beside it', async () => {
        widenCeiling()
        const round = await openRound('1900000')
        const { staked } = await stake(round, [
            { name: 'capped', loan: '1000000', minPayment: '60', collateral: '1000', maxStake: '5000000' },
            { name: 'free', loan: '300000', minPayment: '0', collateral: '102' },
        ])
        const capped = must(staked.get('capped'))
        const free = must(staked.get('free'))
        const participation = await treasury.getParticipation(round.until1)
        const lent = capped.loanAmount + capped.accrueAmount + free.loanAmount + free.accrueAmount

        expect(capped.accrueAmount).toEqual(T - toNano('1000000') - toNano('1000'))
        // nothing is left unlent: the free loan took the rest
        expect(must(participation.totalStaked)).toEqual(lent)
        const pool = toNano('1900000')
        expect(lent).toBeGreaterThan(pool - toNano('1'))
        expect(free.minPayment).toEqual(0n)
        // the top-up is share-only: the seat fee stays as bid
        expect(capped.seatFee).toEqual(toNano('60'))
    })

    it('should fill loans in order of their room, whatever order they arrive in', async () => {
        // two loans that reach T and one that reaches A <= L: the tighter binds first, the looser second,
        // and the third takes what is left
        widenCeiling()
        const round = await openRound('3290000')
        const { staked } = await stake(round, [
            { name: 'free', loan: '300000', minPayment: '0', collateral: '102' },
            { name: 'loose', loan: '700000', minPayment: '0', collateral: '102', maxStake: '5000000' },
            { name: 'tight', loan: '1000000', minPayment: '0', collateral: '102' },
        ])
        const tight = must(staked.get('tight'))
        const loose = must(staked.get('loose'))
        const free = must(staked.get('free'))
        expect(tight.accrueAmount).toEqual(T - toNano('1000000') - toNano('102'))
        expect(loose.accrueAmount).toEqual(T - toNano('700000') - toNano('102'))
        expect(free.accrueAmount).toBeLessThan(free.loanAmount)
        const lent =
            tight.loanAmount +
            tight.accrueAmount +
            loose.loanAmount +
            loose.accrueAmount +
            free.loanAmount +
            free.accrueAmount
        const participation = await treasury.getParticipation(round.until1)
        expect(must(participation.totalStaked)).toEqual(lent)
        // and between them the three lent the whole pool
        expect(lent).toBeGreaterThan(toNano('3290000') - toNano('1'))
    })

    it('should share exactly in proportion while no cap binds', async () => {
        widenCeiling()
        const round = await openRound('1000000')
        const { staked } = await stake(round, [
            { name: 'one', loan: '300000', minPayment: '0', collateral: '102', maxStake: '5000000' },
            { name: 'two', loan: '300000', minPayment: '0', collateral: '102' },
        ])
        const one = must(staked.get('one'))
        const two = must(staked.get('two'))
        // 1 : 1, to the rounding of each muldiv
        const diff = two.accrueAmount - one.accrueAmount
        expect(diff < 0n ? -diff : diff).toBeLessThan(10n)
        expect(one.accrueAmount).toBeGreaterThan(toNano('33000'))
    })
})
