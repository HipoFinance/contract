import { compile } from '@ton/blueprint'
import { Blockchain, SandboxContract, SendMessageResult, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, beginCell, toNano } from '@ton/core'
import {
    bodyOp,
    createNewStakeMsg,
    createVset,
    getElector,
    logTotalFees,
    accumulateFees,
    measuredRatesForFloor,
    revisionFee,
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

describe('Stake Cap', () => {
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
    // Since the share-only top-up (docs/specs/2026-12-12-leftover-top-up-share-only.md) decide caps every
    // top-up at min(max_stake, T) and at the loan itself, A <= L. A cap of the borrower's own is never below
    // T when it is bid, so it binds only once T has risen past it: the tests below bid at T = 305,000 and
    // decide after config 17's max_stake rose to 10,000,000, which makes T 1,350,000 (L_min 300,000 x 4.5).
    function setCeiling(maxStake17: string) {
        setConfig(
            blockchain,
            17n,
            beginCell()
                .storeCoins(toNano('300000'))
                .storeCoins(toNano(maxStake17))
                .storeCoins(toNano('75000000'))
                .storeUint(294912, 32)
                .endCell(),
        )
    }
    const widenCeiling = () => {
        setCeiling('10000000')
    }

    interface Bid {
        name: string
        loan: string
        minPayment: string
        collateral: string
        maxStake?: string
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
    async function stake(round: Awaited<ReturnType<typeof openRound>>, bids: Bid[], beforeElect?: () => void) {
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
        beforeElect?.()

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

    // Runs `run` against the same pinned state once per entry of `variants`, so each sees an identical
    // pool and pays identical storage fees.
    async function fromSameState<T, R>(
        variants: T[],
        run: (round: Awaited<ReturnType<typeof openRound>>, v: T) => Promise<R>,
    ) {
        const now = Math.floor(Date.now() / 1000)
        blockchain.now = now
        const round = await openRound()
        const before = blockchain.snapshot()
        const results: R[] = []
        for (const v of variants) {
            await blockchain.loadFrom(before)
            // the snapshot restores accounts, not the network config a previous run's election advanced
            setConfig(blockchain, config.currentValidators, createVset(round.until1 - round.electedFor, round.until1))
            setCeiling('305000')
            blockchain.now = now
            results.push(await run(round, v))
        }
        return results
    }

    // Rewrites every request of the round as the previous code packed it: no trailing max_stake.
    async function stripCaps(roundSince: bigint) {
        const state = await treasury.getTreasuryState()
        const participation = must(state.participations.get(roundSince))
        for (const dict of [participation.requests, participation.staked]) {
            for (const [key, request] of dict ?? []) {
                // a request packed by the previous code has neither trailing field
                delete request.maxStake
                delete request.seatFee
                dict?.set(key, request)
            }
        }
        state.participations.set(roundSince, participation)
        const balance = await treasury.getBalance()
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

    // Two runs from the same state differ in fees by some thousands of nano: a request carrying the field
    // is a longer message and a larger cell, and request_loan does a little more work on a cap (it is
    // compared with the stake ceiling), which moves the pool's balance and so `available` by that much.
    // The decision itself is the same arithmetic on it; this compares everything but that dust and the
    // stake message, which createNewStakeMsg signs afresh each time.
    function expectSameDecision(a: Request, b: Request) {
        const dust = 50_000n
        expect(a.accrueAmount - b.accrueAmount).toBeLessThan(dust)
        expect(b.accrueAmount - a.accrueAmount).toBeLessThan(dust)
        expect(a.minPayment - b.minPayment).toBeLessThan(dust)
        expect(b.minPayment - a.minPayment).toBeLessThan(dust)
        expect([a.loanAmount, a.stakeAmount, a.borrowerRewardShare, a.requestFee]).toEqual([
            b.loanAmount,
            b.stakeAmount,
            b.borrowerRewardShare,
            b.requestFee,
        ])
    }

    it('should decide a request with no cap exactly as one whose cap does not bind', async () => {
        const runs = await fromSameState(['0', '10000000'], async (round, maxStake) => {
            const { staked } = await stake(
                round,
                [{ name: 'borrower', loan: '300000', minPayment: '400', collateral: '1500', maxStake }],
                widenCeiling,
            )
            return must(staked.get('borrower'))
        })
        const [zero, loose] = runs
        // a lone loan takes as much of the pool as the loan itself (A <= L)
        expect(zero.accrueAmount).toEqual(toNano('300000'))
        expect(zero.maxStake).toEqual(0n)
        // a cap that does not bind changes nothing but the cap itself
        expect(loose.maxStake).toEqual(toNano('10000000'))
        expectSameDecision(loose, zero)
    })

    it('should stop the accrual at the cap and keep the excess in the treasury', async () => {
        const runs = await fromSameState(['0', '400000'], async (round, maxStake) => {
            const { staked } = await stake(
                round,
                [{ name: 'borrower', loan: '300000', minPayment: '400', collateral: '1500', maxStake }],
                widenCeiling,
            )
            const participation = await treasury.getParticipation(round.until1)
            return {
                request: must(staked.get('borrower')),
                totalStaked: must(participation.totalStaked),
                balance: await treasury.getBalance(),
            }
        })
        const [uncapped, capped] = runs

        expect(capped.request.accrueAmount).toEqual(toNano('400000') - toNano('300000') - toNano('1500'))
        expect(capped.request.loanAmount + capped.request.accrueAmount + capped.request.stakeAmount).toEqual(
            toNano('400000'),
        )
        // the top-up is share-only: the seat fee stays as bid
        expect(capped.request.seatFee).toEqual(toNano('400'))
        expect(capped.totalStaked).toEqual(capped.request.loanAmount + capped.request.accrueAmount)

        // what the capped loan did not take is still on the balance, to be counted next round
        const kept = uncapped.request.accrueAmount - capped.request.accrueAmount
        expect(kept).toEqual(toNano('300000') - capped.request.accrueAmount)
        expect(capped.balance - uncapped.balance).toBeGreaterThan(kept - toNano('1'))
        expect(capped.balance - uncapped.balance).toBeLessThan(kept + toNano('1'))
    })

    it('should hand what a capped loan cannot take to the uncapped loan beside it', async () => {
        // Since the forced water-fill (2026-09-28-auction-floors-and-forced-accrual), a cap no longer
        // leaves anything unlent while another accepted loan has room: the excess moves, it does not stay.
        const runs = await fromSameState(['0', '310000'], async (round, maxStake) => {
            const { staked } = await stake(
                round,
                [
                    { name: 'capped', loan: '300000', minPayment: '60', collateral: '1000', maxStake },
                    { name: 'free', loan: '300000', minPayment: '0', collateral: '102' },
                ],
                widenCeiling,
            )
            return { capped: must(staked.get('capped')), free: must(staked.get('free')) }
        })
        const [before, after] = runs

        expect(after.capped.accrueAmount).toEqual(toNano('310000') - toNano('300000') - toNano('1000'))
        expect(after.capped.accrueAmount).toBeLessThan(before.capped.accrueAmount)
        const moved = before.capped.accrueAmount - after.capped.accrueAmount
        const gained = after.free.accrueAmount - before.free.accrueAmount
        const dust = 50_000n
        expect(gained - moved).toBeLessThan(dust)
        expect(moved - gained).toBeLessThan(dust)
    })

    // A cap below the loan and collateral is no longer refused: request_loan_v2 raises a non-zero cap below the
    // stake ceiling T (305,000 here) to it, and T is never below loan + collateral
    // (docs/specs/2026-12-12-loan-size-limits.md).
    it('should raise a cap below the loan and collateral to the stake ceiling, not refuse it', async () => {
        const round = await openRound()
        const borrower = await blockchain.treasury('borrower')
        const loan = await treasury.getLoanAddress(borrower.address, round.until1)
        const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano('501') + fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: '300000',
            seatFee: '400',
            maxStake: '300500.999999999',
            newStakeMsg: await createNewStakeMsg(loan, round.until1),
        })
        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.requestLoanV2), success: true })
        expect((await treasury.getLoanRequest(round.until1, borrower.address)).maxStake).toEqual(toNano('305000'))
    })

    it('should refuse a request in the format before the cap, and bounce its collateral', async () => {
        const round = await openRound()
        const borrower = await blockchain.treasury('borrower')
        const loan = await treasury.getLoanAddress(borrower.address, round.until1)
        const result = await treasury.sendMessage(borrower.getSender(), {
            value: toNano('501') + fees.requestLoanFee,
            body: beginCell()
                .storeUint(op.requestLoan, 32)
                .storeUint(0, 64)
                .storeUint(round.until1, 32)
                .storeCoins(toNano('300000'))
                .storeCoins(toNano('400'))
                .storeRef(await createNewStakeMsg(loan, round.until1))
                .endCell(),
        })
        expect(result.transactions).toHaveTransaction({
            from: borrower.address,
            to: treasury.address,
            body: bodyOp(op.requestLoan),
            success: false,
        })
        expect(result.transactions).toHaveTransaction({ to: borrower.address, inMessageBounced: true })
        expect(await treasury.getLoanRequest(round.until1, borrower.address)).toMatchObject({ found: false })
        expect((await treasury.getTreasuryState()).totalBorrowersStake).toEqual(0n)
    })

    it('should still refuse the old share format, whatever the share', async () => {
        const round = await openRound()
        const borrower = await blockchain.treasury('borrower')
        // a 4-bit coins length of 0 leaves 12 bits, of 1 leaves 4, and of 2 or more runs out of bits
        for (const share of [0n, 0x1fffn, 0x2000n, 26214n, 0xffffn]) {
            const result = await treasury.sendMessage(borrower.getSender(), {
                value: toNano('501') + fees.requestLoanFee,
                body: beginCell()
                    .storeUint(op.requestLoan, 32)
                    .storeUint(0, 64)
                    .storeUint(round.until1, 32)
                    .storeCoins(toNano('300000'))
                    .storeCoins(toNano('400'))
                    .storeUint(share, 16)
                    .storeRef(await createNewStakeMsg(borrower.address, round.until1))
                    .endCell(),
            })
            expect(result.transactions).toHaveTransaction({ body: bodyOp(op.requestLoan), success: false })
            expect(result.transactions).toHaveTransaction({ to: borrower.address, inMessageBounced: true })
        }
        expect(await treasury.getLoanRequest(round.until1, borrower.address)).toMatchObject({ found: false })
        expect((await treasury.getTreasuryState()).totalBorrowersStake).toEqual(0n)
    })

    it('should let a replacement add, change and remove the cap', async () => {
        const round = await openRound()
        const borrower = await blockchain.treasury('borrower')
        const loan = await treasury.getLoanAddress(borrower.address, round.until1)
        const newStakeMsg = await createNewStakeMsg(loan, round.until1)
        const request = (value: bigint, maxStake?: string) =>
            treasury.sendRequestLoanV2(borrower.getSender(), {
                value,
                roundSince: round.until1,
                loanAmount: '300000',
                seatFee: '400',
                maxStake: maxStake ?? '0',
                newStakeMsg,
            })
        const cap = async () => (await treasury.getLoanRequest(round.until1, borrower.address)).maxStake

        await request(toNano('501') + fees.requestLoanFee)
        expect(await cap()).toEqual(0n)
        await request(fees.requestLoanFee, '400000')
        expect(await cap()).toEqual(toNano('400000'))
        await request(fees.requestLoanFee, '350000')
        expect(await cap()).toEqual(toNano('350000'))
        // too low for the collateral already staked: raised to the stake ceiling T (305,000), not refused
        await request(fees.requestLoanFee, '300000')
        expect(await cap()).toEqual(toNano('305000'))
        await request(fees.requestLoanFee, '0')
        expect(await cap()).toEqual(0n)

        // the getter and the raw dict agree, and the collateral carried through every replacement: each of the four
        // attached a whole request fee and paid only its gas, so the rest was added
        const loanRequest = await treasury.getLoanRequest(round.until1, borrower.address)
        const raw = must((await treasury.getParticipation(round.until1)).requests?.get(idOf(borrower.address)))
        expect(raw.maxStake).toEqual(loanRequest.maxStake)
        const added = 4n * (fees.requestLoanFee - revisionFee(fees.requestLoanFee, 0))
        expect(loanRequest.stakeAmount).toEqual(toNano('501') + added)
    })

    it('should read a request packed by the previous code as uncapped, standing or staked', async () => {
        // standing across the upgrade: the cap it was sent with is lost, and it is decided uncapped
        const now = Math.floor(Date.now() / 1000)
        blockchain.now = now
        const round = await openRound()
        // a pool floor of about 400 GRAM on this loan, from measured rates seeded into storage (the floor
        // follows the measured rates, which a settlement moves)
        const floored = await treasury.getTreasuryState()
        Object.assign(floored, measuredRatesForFloor(1333334n))
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(floored),
                balance: await treasury.getBalance(),
            }),
        )
        const borrower = await blockchain.treasury('borrower')
        const loan = await treasury.getLoanAddress(borrower.address, round.until1)
        await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano('1100') + fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: '300000',
            seatFee: '0',
            maxStake: '400000',
            newStakeMsg: await createNewStakeMsg(loan, round.until1),
        })
        await stripCaps(round.until1)
        const standing = must((await treasury.getParticipation(round.until1)).requests?.get(idOf(borrower.address)))
        expect(standing.maxStake).toBeUndefined()
        expect(await treasury.getLoanRequest(round.until1, borrower.address)).toMatchObject({
            found: true,
            maxStake: 0n,
        })

        widenCeiling()
        const since2 = nowSec() - round.times.participateSince + round.times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(since2, since2 + round.electedFor))
        setConfig(blockchain, config.nextValidators, null)
        await treasury.sendParticipateInElection({ roundSince: round.until1 })
        const staked = new Map<string, Request>()
        staked.set(
            'borrower',
            must((await treasury.getParticipation(round.until1)).staked?.get(idOf(borrower.address))),
        )
        // uncapped means capped at T, and A <= L binds first
        expect(must(staked.get('borrower')).accrueAmount).toEqual(toNano('300000'))

        // staked across the upgrade: recovers and settles as it always did
        await stripCaps(round.until1)
        const old = must((await treasury.getParticipation(round.until1)).staked?.get(idOf(borrower.address)))
        expect(old.maxStake).toBeUndefined()
        const loans = new Map([['borrower', loan]])
        const { result, before, after } = await recover(round.until1, loans, staked, '300')
        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.recoverStakeResult), success: true })
        // the loan's pool floor is ~400, unscaled since the top-up is share-only. The loan is elected and the only
        // one of its round, so its answer is fully charged and the floor is waived: the pool books its share of
        // the ~300 reward, under the floor
        const owed = old.minPayment
        expect(owed).toBeBetween('400', '400.001')
        const booked = after.totalCoins - before.totalCoins
        // nine tenths of the floor, net of the governance fee: a waived answer is bounded below by it
        const take = (owed * 9n + 9n) / 10n
        expect(booked).toEqual(take - (take * 4096n) / 65535n)
        expect(paidTo(result, borrower.address)).toBeGreaterThanOrEqual(old.stakeAmount + toNano('300') - owed)
        expect(after.totalBorrowersStake).toEqual(0n)
        expect(after.participations.get(round.until1)?.state).not.toEqual(ParticipationState.Recovering)
    })
})
