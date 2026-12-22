import { compile } from '@ton/blueprint'
import { Blockchain, SandboxContract, SendMessageResult, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, Message, beginCell, toNano } from '@ton/core'
import {
    bodyOp,
    compileTreasuryWithDecideBatch,
    createNewStakeMsg,
    createVset,
    getElector,
    logTotalFees,
    measuredFloorFor,
    measuredRatesForFloor,
    setConfig,
    updateFeeConfig,
} from './helper'
import { config, op } from '../wrappers/common'
import {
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
import { burnerAddress } from '../wrappers/burner'

describe('Loan size limits', () => {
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
    let seatRecipient: SandboxContract<TreasuryContract>
    let treasury: SandboxContract<Treasury>
    let parent: SandboxContract<Parent>
    let fees: TreasuryFees
    let electorAddress: Address
    // the minimum loan the next deployment stores, in whole GRAM
    let storedMinLoan = 680000n

    async function deploy() {
        blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        updateFeeConfig(blockchain)
        setStakeConfig(300000n, 10000000n, 294912n)
        halter = await blockchain.treasury('halter')
        governor = await blockchain.treasury('governor')
        seatRecipient = await blockchain.treasury('seat-fee-recipient')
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
                    minRequestStake: storedMinLoan,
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
                    minSeatRate: 0n,
                    seatFeeRecipient: seatRecipient.address,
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
    }

    beforeEach(async () => {
        storedMinLoan = 680000n
        await deploy()
    })

    // config 17: min_stake, max_stake (whole GRAM) and max_stake_factor (1/65536)
    function setStakeConfig(minStake: bigint, maxStake: bigint, factor: bigint) {
        setConfig(
            blockchain,
            17n,
            beginCell()
                .storeCoins(toNano(minStake))
                .storeCoins(toNano(maxStake))
                .storeCoins(toNano('75000000'))
                .storeUint(factor, 32)
                .endCell(),
        )
    }

    const nowSec = () => BigInt(blockchain.now ?? Math.floor(Date.now() / 1000))
    const FOUR_HOURS = 4 * 3600

    async function openRound(deposit = '700000') {
        blockchain.now = Math.floor(Date.now() / 1000)
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = nowSec()
        const until1 = since1 + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since1, until1))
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
        const t = await treasury.getTimes()
        return { until1, electedFor, B: Number(t.participateSince) - FOUR_HOURS, D: Number(t.participateSince) }
    }

    // One bid straight to request_loan_v2 at chain time `at` (default: now). Whole GRAM amounts.
    async function bid(
        round: Awaited<ReturnType<typeof openRound>>,
        name: string,
        b: { loan: string; collateral: string; maxStake?: string; maxFactor?: bigint; at?: number },
    ) {
        if (b.at !== undefined) blockchain.now = b.at
        const borrower = await blockchain.treasury(name)
        const loan = await treasury.getLoanAddress(borrower.address, round.until1)
        const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano(b.collateral) + fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: b.loan,
            seatFee: '0',
            maxStake: b.maxStake ?? '0',
            newStakeMsg: await createNewStakeMsg(loan, round.until1, b.maxFactor),
        })
        return { borrower, result }
    }

    function accepted(result: SendMessageResult, borrower: Address) {
        expect(result.transactions).toHaveTransaction({
            from: borrower,
            to: treasury.address,
            body: bodyOp(op.requestLoanV2),
            success: true,
        })
    }

    function refused(result: SendMessageResult, borrower: Address, exitCode: number) {
        expect(result.transactions).toHaveTransaction({
            from: borrower,
            to: treasury.address,
            body: bodyOp(op.requestLoanV2),
            success: false,
            exitCode,
        })
    }

    // set_loan_limits from the governor (or `via`), the maximum stake 0 for none
    async function setFloors(minLoan: bigint, maxStakeLimit = 0n, via: SandboxContract<TreasuryContract> = governor) {
        return treasury.sendSetLoanLimits(via.getSender(), { value: '1', minLoan, maxStakeLimit })
    }

    // set_loan_limits, both limits in whole GRAM, the maximum stake 0 for none
    async function setLimits(via: SandboxContract<TreasuryContract>, minLoan: bigint, maxStakeLimit: bigint) {
        return treasury.sendSetLoanLimits(via.getSender(), { value: '1', minLoan, maxStakeLimit })
    }

    const INSUFFICIENT = 102 // err::insufficient_funds
    const INVALID = 109 // err::invalid_parameters
    const NOT_ACCEPTING = 201 // err::not_accepting_loan_requests

    // T = 680,000 * 4.5 = 3,060,000 GRAM
    it('should refuse a loan below the minimum, and accept one at it', async () => {
        const round = await openRound()
        const low = await bid(round, 'low', { loan: '679999.999999999', collateral: '1000' })
        refused(low.result, low.borrower.address, INSUFFICIENT)
        const ok = await bid(round, 'ok', { loan: '680000', collateral: '1000' })
        accepted(ok.result, ok.borrower.address)
    })

    it('should refuse loan + collateral above T, and accept it at T', async () => {
        const round = await openRound()
        // no stored maximum stake: T is the live code's, and index 30 reads 0
        expect((await treasury.getTreasuryState()).maxStakeLimit).toEqual(0n)
        const over = await bid(round, 'over', { loan: '3059000', collateral: '1000.000000001' })
        refused(over.result, over.borrower.address, INVALID)
        const at = await bid(round, 'at', { loan: '3059000', collateral: '1000' })
        accepted(at.result, at.borrower.address)
    })

    it('should follow config 17: a lower factor lowers T, and max_stake caps it', async () => {
        const round = await openRound()
        setStakeConfig(300000n, 10000000n, 196608n) // 3.0: T = 2,040,000
        const over = await bid(round, 'over', { loan: '2039000', collateral: '1000.000000001', maxFactor: 196608n })
        refused(over.result, over.borrower.address, INVALID)
        const at = await bid(round, 'at', { loan: '2039000', collateral: '1000', maxFactor: 196608n })
        accepted(at.result, at.borrower.address)

        setStakeConfig(300000n, 2500000n, 294912n) // config 17's max_stake binds: T = 2,500,000
        const capOver = await bid(round, 'capOver', { loan: '2499000', collateral: '1000.000000001' })
        refused(capOver.result, capOver.borrower.address, INVALID)
        const capAt = await bid(round, 'capAt', { loan: '2499000', collateral: '1000' })
        accepted(capAt.result, capAt.borrower.address)
    })

    it('should refuse a signed max_factor below config 17, and accept it at config 17', async () => {
        const round = await openRound()
        const low = await bid(round, 'low', { loan: '680000', collateral: '1000', maxFactor: 294911n })
        refused(low.result, low.borrower.address, INVALID)
        const ok = await bid(round, 'ok', { loan: '680000', collateral: '1000', maxFactor: 294912n })
        accepted(ok.result, ok.borrower.address)
        const high = await bid(round, 'high', { loan: '680000', collateral: '1000', maxFactor: 400000n })
        accepted(high.result, high.borrower.address)
    })

    it('should store a non-zero max_stake below T as T, and 0 as 0', async () => {
        const round = await openRound()
        const capped = await bid(round, 'capped', { loan: '1000000', collateral: '1000', maxStake: '1500000' })
        accepted(capped.result, capped.borrower.address)
        expect((await treasury.getLoanRequest(round.until1, capped.borrower.address)).maxStake).toEqual(
            toNano('3060000'),
        )
        const above = await bid(round, 'above', { loan: '1000000', collateral: '1000', maxStake: '3500000' })
        accepted(above.result, above.borrower.address)
        expect((await treasury.getLoanRequest(round.until1, above.borrower.address)).maxStake).toEqual(
            toNano('3500000'),
        )
        const none = await bid(round, 'none', { loan: '1000000', collateral: '1000' })
        accepted(none.result, none.borrower.address)
        expect((await treasury.getLoanRequest(round.until1, none.borrower.address)).maxStake).toEqual(0n)
    })

    it('should hold a revision to the raised minimum while bids are open, and leave the standing request alone', async () => {
        const round = await openRound()
        const early = round.B - 1000
        const first = await bid(round, 'first', { loan: '1000000', collateral: '1000', maxStake: '3500000', at: early })
        accepted(first.result, first.borrower.address)
        const standing = await treasury.getLoanRequest(round.until1, first.borrower.address)
        // the governor raises L_min while bids are open: T = 800,000 * 4.5 = 3,600,000, above the standing cap
        const raised = await setFloors(800000n)
        expect(raised.transactions).toHaveTransaction({ to: treasury.address, success: true })
        const revise = async (
            borrower: SandboxContract<TreasuryContract>,
            loan: string,
            maxStake: string,
            maxFactor?: bigint,
        ) => {
            blockchain.now = early + 10
            const loanAddress = await treasury.getLoanAddress(borrower.address, round.until1)
            return treasury.sendRequestLoanV2(borrower.getSender(), {
                value: fees.requestLoanFee,
                roundSince: round.until1,
                loanAmount: loan,
                seatFee: '0',
                maxStake,
                newStakeMsg: await createNewStakeMsg(loanAddress, round.until1, maxFactor),
            })
        }
        // below the new minimum, over T and a low max_factor are each refused, and the old request stands
        refused(await revise(first.borrower, '799999', '3500000'), first.borrower.address, INSUFFICIENT)
        refused(await revise(first.borrower, '3600000', '3500000'), first.borrower.address, INVALID)
        refused(await revise(first.borrower, '900000', '3500000', 294911n), first.borrower.address, INVALID)
        expect(await treasury.getLoanRequest(round.until1, first.borrower.address)).toEqual(standing)
        // a cap below the new T is raised to it, a cap above stays
        const lower = await revise(first.borrower, '900000', '3500000')
        accepted(lower, first.borrower.address)
        expect((await treasury.getLoanRequest(round.until1, first.borrower.address)).maxStake).toEqual(
            toNano('3600000'),
        )
    })

    it('should refuse a revision after the close with 201, and store no cap', async () => {
        const round = await openRound()
        const first = await bid(round, 'first', { loan: '1000000', collateral: '1000', at: round.B - 1000 })
        accepted(first.result, first.borrower.address)
        const standing = await treasury.getLoanRequest(round.until1, first.borrower.address)
        blockchain.now = round.B + 100
        const loanAddress = await treasury.getLoanAddress(first.borrower.address, round.until1)
        const result = await treasury.sendRequestLoanV2(first.borrower.getSender(), {
            value: fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: '900000',
            seatFee: '0',
            maxStake: '1500000',
            newStakeMsg: await createNewStakeMsg(loanAddress, round.until1),
        })
        refused(result, first.borrower.address, NOT_ACCEPTING)
        expect(await treasury.getLoanRequest(round.until1, first.borrower.address)).toEqual(standing)
    })

    it('should refuse every bid when the stored minimum is 0', async () => {
        storedMinLoan = 0n
        await deploy()
        const round = await openRound()
        const r = await bid(round, 'b', { loan: '680000', collateral: '1000' })
        refused(r.result, r.borrower.address, INVALID) // L + S <= T = 0 fails
    })

    it('should store the minimum loan, and refuse 0, a maximum under 1.1 times it, a low ceiling', async () => {
        await openRound() // bids are open: a change of either limit lands only outside the fee-change window
        const stranger = await blockchain.treasury('stranger')
        const denied = await setFloors(700000n, 0n, stranger)
        expect(denied.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.setLoanLimits),
            success: false,
            exitCode: 103, // err::access_denied
        })
        for (const [minLoan, maxStakeLimit] of [
            [700000n, 1n],
            [0n, 0n],
            [750n, 0n],
            [66666n, 0n], // T = 299,997 GRAM, under 300,001
        ] as const) {
            const r = await setFloors(minLoan, maxStakeLimit)
            expect(r.transactions).toHaveTransaction({
                to: treasury.address,
                body: bodyOp(op.setLoanLimits),
                success: false,
                exitCode: INVALID,
            })
        }
        const state0 = await treasury.getTreasuryState()
        expect([state0.minRequestStake, state0.maxStakeLimit]).toEqual([680000n, 0n])

        // 66,889 * 4.5 = 301,000.5: just enough
        const ok = await setFloors(66889n)
        expect(ok.transactions).toHaveTransaction({ to: treasury.address, success: true })
        const state1 = await treasury.getTreasuryState()
        expect([state1.poolFloorRate, state1.minRequestStake, state1.maxStakeLimit]).toEqual([0n, 66889n, 0n])
        // T uses config 17 of that message: with a factor of 3.0, 66,889 gives 200,667 and is refused
        setStakeConfig(300000n, 10000000n, 196608n)
        const low = await setFloors(66889n)
        expect(low.transactions).toHaveTransaction({ to: treasury.address, success: false, exitCode: INVALID })
    })

    // -----------------------------------------------------------------------------------------------
    // The tail fill (Decision 2). L_min 680,000, T 3,060,000, config 17's min_stake 300,000.
    // -----------------------------------------------------------------------------------------------

    const G = (n: number | string) => toNano(String(n))
    const T = G(3060000)
    const idOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'))
    const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b

    // a request with its stake message as a hash, so that two reads of the same request compare equal
    const plain = (r: Request) => ({ ...r, newStakeMsg: r.newStakeMsg.hash().toString('hex') })

    function must<V>(value: V | undefined): V {
        if (value === undefined) throw new Error('expected a value')
        return value
    }

    // Seeds both measured rates, written into storage, with the rate whose pool floor is `rate` per GRAM lent (the
    // floor follows the measured rates).
    async function setPoolFloorRate(rate: bigint) {
        const state = await treasury.getTreasuryState()
        Object.assign(state, measuredRatesForFloor(rate))
        await rewrite(state)
    }

    // Writes `state` back as the treasury's data (or keeps the data), with its code or `code`, and its balance.
    async function rewrite(state: Awaited<ReturnType<Treasury['getTreasuryState']>> | null, code?: Cell) {
        const c = await blockchain.getContract(treasury.address)
        if (c.accountState?.type !== 'active') throw new Error('treasury not active')
        const data = state == null ? c.accountState.state.data : treasuryConfigToCell(state)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: code ?? c.accountState.state.code ?? treasuryCode,
                data: data ?? Cell.EMPTY,
                balance: c.balance,
            }),
        )
    }

    type Round = Awaited<ReturnType<typeof openRound>>

    // One accepted bid with exact amounts in nanoGRAM; the collateral is exactly `collateral`.
    async function place(
        round: Round,
        name: string,
        b: { loan: bigint; collateral: bigint; seatFee?: bigint; maxStake?: bigint },
    ) {
        const borrower = await blockchain.treasury(name)
        const loan = await treasury.getLoanAddress(borrower.address, round.until1)
        const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: b.collateral + fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: b.loan,
            seatFee: b.seatFee ?? 0n,
            maxStake: b.maxStake ?? 0n,
            newStakeMsg: await createNewStakeMsg(loan, round.until1),
        })
        accepted(result, borrower.address)
        return { borrower, addr: idOf(borrower.address), result }
    }

    const isOp = (body: Cell | undefined, opcode: number) =>
        body != null && body.beginParse().remainingBits >= 32 && body.beginParse().loadUint(32) === opcode

    // participate_in_election, stepping through its chain, with distribute's available amount set to
    // `available` (never above what distribute made available). Returns the staked loans, the borrowers
    // refunded, and the decide messages it took.
    async function decide(round: Round, available: bigint) {
        const times = await treasury.getTimes()
        const since2 = nowSec() - times.participateSince + times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(since2, since2 + round.electedFor))
        setConfig(blockchain, config.nextValidators, null)
        const message: Message = {
            info: { type: 'external-in', dest: treasury.address, importFee: 0n },
            body: beginCell()
                .storeUint(op.participateInElection, 32)
                .storeUint(0, 64)
                .storeUint(round.until1, 32)
                .endCell(),
        }
        const iter = await blockchain.sendMessageIter(message)
        await iter.next()
        const state = await treasury.getTreasuryState()
        const p = must(state.participations.get(round.until1))
        expect(available).toBeLessThanOrEqual(p.totalStaked ?? 0n)
        p.totalStaked = available
        await rewrite(state)
        let decides = 0
        const refunded = new Set<bigint>()
        const sent = new Map<string, bigint>()
        for (;;) {
            const n = await iter.next()
            if (n.done === true) break
            const t = n.value
            expect(t.description.type === 'generic' && t.description.aborted).toBe(false)
            if (isOp(t.inMessage?.body, op.decideLoanRequests)) decides += 1
            const info = t.inMessage?.info
            if (info?.type === 'internal') {
                if (isOp(t.inMessage?.body, op.requestRejected)) refunded.add(idOf(info.dest))
                if (isOp(t.inMessage?.body, op.proxyNewStake)) sent.set(info.dest.toString(), info.value.coins)
            }
        }
        const staked = (await treasury.getParticipation(round.until1)).staked ?? Dictionary.empty()
        let lent = 0n
        for (const r of staked.values()) lent += r.loanAmount + r.accrueAmount
        return { staked, refunded, decides, lent, sent }
    }

    // The stake message to a borrower's loan carries the stored L' + A + S and the proxy fee.
    async function expectStakeSent(round: Round, borrower: Address, r: Request, sent: Map<string, bigint>) {
        const loan = await treasury.getLoanAddress(borrower, round.until1)
        const value = must(sent.get(loan.toString()))
        expect(value - (r.loanAmount + r.accrueAmount + r.stakeAmount)).toBeBetween(0n, G(2))
    }

    function valueTo(result: SendMessageResult, to: Address, opcode: number): bigint {
        for (const t of result.transactions) {
            const info = t.inMessage?.info
            if (info?.type !== 'internal' || !info.dest.equals(to)) continue
            if (isOp(t.inMessage?.body, opcode)) return info.value.coins
        }
        return 0n
    }

    // The elector pays the loan back its stake plus `delta`, and the round settles.
    async function settle(round: Round, borrower: Address, staked: Request, delta: bigint) {
        const loan = await treasury.getLoanAddress(borrower, round.until1)
        const credit = staked.loanAmount + staked.accrueAmount + staked.stakeAmount + delta
        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        credits.set(idOf(loan), credit)
        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({
                    currentElection: createElectionConfig({ electAt: round.until1 }),
                    credits,
                }),
                balance: credit + G(1),
            }),
        )
        setConfig(blockchain, config.currentValidators, createVset(0n, 1n))
        await treasury.sendVsetChanged({ roundSince: round.until1 })
        setConfig(blockchain, config.currentValidators, createVset(1n, 2n))
        await treasury.sendVsetChanged({ roundSince: round.until1 })
        const state = await treasury.getTreasuryState()
        must(state.participations.get(round.until1)).stakeHeldUntil = 0n
        await rewrite(state)
        const before = await treasury.getTreasuryState()
        const result = await treasury.sendFinishParticipation({ roundSince: round.until1 })
        const after = await treasury.getTreasuryState()
        expect(result.transactions).not.toHaveTransaction({ to: treasury.address, success: false })
        return {
            after,
            newCoins: after.totalCoins - before.totalCoins,
            seat: valueTo(result, seatRecipient.address, op.takeSeatFee),
            burned: valueTo(result, burnerAddress(), op.takeBorrowerFee),
            fromLoan: valueTo(result, treasury.address, op.recoverStakeResult),
        }
    }

    const rPool = 585938n
    const mOf = (loan: bigint) => measuredFloorFor(rPool, loan)

    it('should close Idris’s attack: 100 decoys at T, the first lent whole, the second filled, the rest refunded', async () => {
        await setPoolFloorRate(rPool)
        const round = await openRound('4200000')
        const real1 = await place(round, 'real-1', { loan: G(1000000), collateral: G(1000), seatFee: G(50) })
        const real2 = await place(round, 'real-2', { loan: G(1100000), collateral: G(1000), seatFee: G(55) })
        const S = G(2300)
        const L = T - S
        const seatFee = G('305.77')
        const decoys: { borrower: SandboxContract<TreasuryContract>; addr: bigint }[] = []
        const evicted = new Set<bigint>()
        for (let i = 0; i < 100; i++) {
            const d = await place(round, 'decoy-' + String(i), { loan: L, collateral: S, seatFee })
            decoys.push(d)
            for (const t of d.result.transactions) {
                const info = t.inMessage?.info
                if (info?.type === 'internal' && isOp(t.inMessage?.body, op.requestRejected))
                    evicted.add(idOf(info.dest))
            }
        }
        // every real bid was evicted
        expect(evicted).toEqual(new Set([real1.addr, real2.addr]))
        decoys.sort((a, b) => (a.addr < b.addr ? -1 : 1))
        const V = G(4144000)
        const { staked, refunded, lent, sent } = await decide(round, V)
        expect(staked.size).toEqual(2)
        // a bucket is taken lowest address first
        const first = must(staked.get(decoys[0].addr))
        const second = must(staked.get(decoys[1].addr))
        expect([first.loanAmount, first.accrueAmount]).toEqual([L, 0n])
        const fill = V - L
        expect([second.loanAmount, second.accrueAmount]).toEqual([fill, 0n])
        expect(second.minPayment).toEqual(ceilDiv(mOf(L) * fill, L))
        expect(second.seatFee).toEqual((seatFee * fill) / L)
        expect(lent).toEqual(V)
        expect(refunded.size).toEqual(98)
        expect(refunded.has(decoys[0].addr) || refunded.has(decoys[1].addr)).toBe(false)
        await expectStakeSent(round, decoys[0].borrower.address, first, sent)
        await expectStakeSent(round, decoys[1].borrower.address, second, sent)
    }, 300000)

    it('should store a tail fill as L′ = V, m′ rounded up and F′ rounded down, other fields unchanged', async () => {
        await setPoolFloorRate(rPool)
        const round = await openRound('900000')
        const loan = G(1000000) + 7n
        const seatFee = G(50) + 3n
        const b = await place(round, 'b', { loan, collateral: G(1000), seatFee, maxStake: G(3500000) })
        const standing = must(
            (await treasury.getTreasuryState()).participations.get(round.until1)?.requests?.get(b.addr),
        )
        const V = G('700000.123456789')
        const { staked, lent } = await decide(round, V)
        const r = must(staked.get(b.addr))
        // L' / L is not a whole fraction, so both roundings are exercised
        expect((standing.minPayment * V) % loan).not.toEqual(0n)
        expect((seatFee * V) % loan).not.toEqual(0n)
        expect(plain(r)).toEqual(
            plain({
                ...standing,
                loanAmount: V,
                minPayment: ceilDiv(standing.minPayment * V, loan),
                seatFee: (seatFee * V) / loan,
            }),
        )
        expect(lent).toEqual(V)
    })

    it('should fill a remainder of exactly L_min, and refund the bid when it is a nanoGRAM less and every loan is full', async () => {
        const run = async (remainder: bigint) => {
            await deploy()
            const round = await openRound('4000000')
            // loan + collateral = T: no room for a top-up
            const full = await place(round, 'full', { loan: G(3059000), collateral: G(1000), seatFee: G(200) })
            const tail = await place(round, 'tail', { loan: G(1000000), collateral: G(1000), seatFee: G(10) })
            const V = G(3059000) + remainder
            const result = await decide(round, V)
            return { ...result, V, full, tail }
        }
        const exact = await run(G(680000))
        expect(must(exact.staked.get(exact.tail.addr)).loanAmount).toEqual(G(680000))
        expect(exact.lent).toEqual(exact.V)
        const under = await run(G(680000) - 1n)
        expect(under.staked.has(under.tail.addr)).toBe(false)
        expect(under.refunded.has(under.tail.addr)).toBe(true)
        // the full loan cannot take it, so it idles
        expect(under.V - under.lent).toEqual(G(680000) - 1n)
    })

    it('should refund a bid when the remainder is under L_min, and lend a smaller bid below it whole', async () => {
        const round = await openRound('2000000')
        const b1 = await place(round, 'b1', { loan: G(1000000), collateral: G(1000), seatFee: G(100) })
        const b2 = await place(round, 'b2', { loan: G(900000), collateral: G(1000), seatFee: G(80) })
        const b3 = await place(round, 'b3', { loan: G(680000), collateral: G(1000), seatFee: G(60) })
        // the minimum rises to 700,000 after the bids: 690,000 is left after b1, under the minimum but enough for b3
        const raised = await setFloors(700000n)
        expect(raised.transactions).toHaveTransaction({ to: treasury.address, success: true })
        const V = G(1690000)
        const { staked, refunded, lent } = await decide(round, V)
        expect(refunded).toEqual(new Set([b2.addr]))
        expect(must(staked.get(b1.addr)).loanAmount).toEqual(G(1000000))
        expect(must(staked.get(b3.addr)).loanAmount).toEqual(G(680000))
        // the last 10,000 is a top-up, so nothing idles
        expect(lent).toEqual(V)
    })

    it('should give the top bid the whole round as a tail fill when the round is below T', async () => {
        const round = await openRound('2500000')
        const top = await place(round, 'top', { loan: G(3059000), collateral: G(1000), seatFee: G(200) })
        const next = await place(round, 'next', { loan: G(700000), collateral: G(1000), seatFee: G(10) })
        const V = G(2000000)
        const { staked, refunded, lent } = await decide(round, V)
        expect(must(staked.get(top.addr)).loanAmount).toEqual(V)
        expect(refunded).toEqual(new Set([next.addr]))
        expect(lent).toEqual(V)
    })

    it('should refund a bid whose V + S is under min_stake + 1 GRAM, and fill the next one that passes', async () => {
        const run = async (yCollateral: bigint) => {
            await deploy()
            setStakeConfig(800000n, 10000000n, 294912n)
            const round = await openRound('800000')
            const x = await place(round, 'x', { loan: G(1000000), collateral: G(1000), seatFee: G(100) })
            const y = await place(round, 'y', { loan: G(1000000), collateral: yCollateral, seatFee: G(90) })
            const z = await place(round, 'z', { loan: G(1000000), collateral: G(200000), seatFee: G(80) })
            const result = await decide(round, G(700000))
            return { ...result, x, y, z }
        }
        // V + S = 800,001 exactly: filled
        const at = await run(G(100001))
        expect(must(at.staked.get(at.y.addr)).loanAmount).toEqual(G(700000))
        expect(at.refunded).toEqual(new Set([at.x.addr, at.z.addr]))
        // a nanoGRAM under: refunded, and the walk goes on to the next bid with L > V
        const under = await run(G(100001) - 1n)
        expect(must(under.staked.get(under.z.addr)).loanAmount).toEqual(G(700000))
        expect(under.refunded).toEqual(new Set([under.x.addr, under.y.addr]))
    })

    it('should decide requests above a lowered T as usual: lent whole or filled, with no top-up, and none refunded', async () => {
        const round = await openRound('4500000')
        const decoys: bigint[] = []
        for (let i = 0; i < 100; i++) {
            decoys.push(
                (await place(round, 'decoy-' + String(i), { loan: G(3059000), collateral: G(1000), seatFee: G(306) }))
                    .addr,
            )
        }
        decoys.sort((a, b) => (a < b ? -1 : 1))
        // the governor cuts the minimum loan after the bids: T = 500,000 * 4.5 = 2,250,000, under every stake
        const cut = await setFloors(500000n)
        expect(cut.transactions).toHaveTransaction({ to: treasury.address, success: true })
        const V = G(4000000)
        const { staked, refunded, lent } = await decide(round, V)
        expect(must(staked.get(decoys[0])).loanAmount).toEqual(G(3059000))
        expect(must(staked.get(decoys[1])).loanAmount).toEqual(V - G(3059000))
        for (const r of staked.values()) expect(r.accrueAmount).toEqual(0n)
        expect(refunded.size).toEqual(98)
        expect(lent).toEqual(V)
    }, 300000)

    // A request as the live code (7cc86109) stores it: the request layout is the same, the live code never
    // checked L + S against T or the signed max_factor, and its loan_config and participation records have
    // none of the new tails.
    async function liveLayoutRequest(round: Round, addr: bigint, change: Partial<Request>) {
        const state = await treasury.getTreasuryState()
        Object.assign(state, { lastMeasuredRate: -1n, previousMeasuredRate: -1n, margin: -1n, assumedFine: -1n })
        const p = must(state.participations.get(round.until1))
        const r = must(p.requests?.get(addr))
        p.requests?.set(addr, { ...r, ...change })
        state.participations.set(round.until1, { ...p, rateP: undefined, weightW: undefined, gainG: undefined })
        await rewrite(state)
    }

    it('should decide a live-layout request with L = 5,000,000 as usual: whole when it fits, else filled, no top-up', async () => {
        const run = async (V: bigint) => {
            await deploy()
            const round = await openRound('6100000')
            const big = await place(round, 'big', { loan: G(1000000), collateral: G(1000), seatFee: G(500) })
            await liveLayoutRequest(round, big.addr, { loanAmount: G(5000000) })
            const result = await decide(round, V)
            return must(result.staked.get(big.addr))
        }
        const whole = await run(G(6000000))
        expect([whole.loanAmount, whole.accrueAmount]).toEqual([G(5000000), 0n])
        const filled = await run(G(4000000))
        expect([filled.loanAmount, filled.accrueAmount]).toEqual([G(4000000), 0n])
    })

    it('should give a live-layout request signing max_factor 1.0 no top-up while f_g is 2^32 - 1, and still lend it L', async () => {
        const round = await openRound('1500000')
        const low = await place(round, 'low', { loan: G(1000000), collateral: G(1000), seatFee: G(50) })
        const loan = await treasury.getLoanAddress(low.borrower.address, round.until1)
        await liveLayoutRequest(round, low.addr, { newStakeMsg: await createNewStakeMsg(loan, round.until1, 65536n) })
        const off = await treasury.sendSetAssumedFine(governor.getSender(), { value: '1', finePart: (1n << 32n) - 1n })
        expect(off.transactions).toHaveTransaction({ to: treasury.address, success: true })
        const V = G(1400000)
        const { staked, lent } = await decide(round, V)
        const r = must(staked.get(low.addr))
        expect([r.loanAmount, r.accrueAmount]).toEqual([G(1000000), 0n])
        expect(V - lent).toEqual(G(400000))
    })

    it('should charge a rejected tail fill m′ + b + F′ from collateral and bring L′ back; a punished fill leaves no deficit', async () => {
        const run = async (delta: bigint) => {
            await deploy()
            await treasury.sendSetBorrowerFee(governor.getSender(), { value: '1', newBorrowerFee: 1000n })
            await setPoolFloorRate(rPool)
            const round = await openRound('900000')
            const b = await place(round, 'b', { loan: G(1000000), collateral: G(2000), seatFee: G(50) })
            const { staked } = await decide(round, G('700000.5'))
            const r = must(staked.get(b.addr))
            expect(r.loanAmount).toEqual(G('700000.5'))
            return { r, s: await settle(round, b.borrower.address, r, delta) }
        }
        const rejected = await run(0n)
        expect(rejected.s.fromLoan).toBeGreaterThanOrEqual(rejected.r.loanAmount + rejected.r.stakeAmount)
        // the governance fee is 4096 / 65535 of the pool's take
        expect(rejected.s.newCoins).toEqual(rejected.r.minPayment - (rejected.r.minPayment * 4096n) / 65535n)
        expect(rejected.s.burned).toEqual(G(1))
        expect(rejected.s.seat).toEqual(rejected.r.seatFee)
        expect(rejected.s.after.deficit).toEqual(0n)
        // punished by the largest fine, 101 GRAM flat: the collateral still covers it, the floor and the fee
        const punished = await run(-G(101))
        expect(punished.s.after.deficit).toEqual(0n)
        expect(punished.s.newCoins).toEqual(punished.r.minPayment - (punished.r.minPayment * 4096n) / 65535n)
        expect(punished.s.seat).toEqual(punished.r.seatFee)
    })

    it('should give the same result when the decide chain splits right after the tail fill', async () => {
        const variant = await compileTreasuryWithDecideBatch(2)
        const round = await openRound('3000000')
        const whole = await place(round, 'whole', { loan: G(1000000), collateral: G(1000), seatFee: G(100) })
        const filled = await place(round, 'filled', { loan: G(2000000), collateral: G(1000), seatFee: G(180) })
        const below1 = await place(round, 'below-1', { loan: G(700000), collateral: G(1000), seatFee: G(30) })
        const below2 = await place(round, 'below-2', { loan: G(800000), collateral: G(1000), seatFee: G(20) })
        const vset = (await treasury.getTimes()).currentRoundSince
        const snapshot = blockchain.snapshot()
        const V = G(2500000)
        const one = await decide(round, V)
        expect(one.decides).toEqual(1)
        await blockchain.loadFrom(snapshot)
        setConfig(blockchain, config.currentValidators, createVset(vset, round.until1))
        // two requests per message: the first message decides `whole` and fills `filled`, then continues
        await rewrite(null, variant)
        const split = await decide(round, V)
        expect(split.decides).toEqual(3)
        expect(must(one.staked.get(filled.addr)).loanAmount).toEqual(G(1500000))
        for (const b of [whole, filled]) {
            expect(plain(must(split.staked.get(b.addr)))).toEqual(plain(must(one.staked.get(b.addr))))
        }
        expect(split.staked.size).toEqual(2)
        expect(split.refunded).toEqual(new Set([below1.addr, below2.addr]))
        expect(one.refunded).toEqual(split.refunded)
        expect(split.lent).toEqual(V)
    })
    // -----------------------------------------------------------------------------------------------
    // The stored maximum stake (docs/specs/2026-12-16-recovery-retry-and-governance-guards.md, Decision 12).
    // L_min 680,000; without it T is 3,060,000.
    // -----------------------------------------------------------------------------------------------

    it('should cap the stake ceiling at a maximum stake of 3,000,000, and let a lower factor term win', async () => {
        const round = await openRound()
        const set = await setLimits(governor, 680000n, 3000000n)
        expect(set.transactions).toHaveTransaction({ to: treasury.address, success: true })
        expect((await treasury.getTreasuryState()).maxStakeLimit).toEqual(3000000n)
        const over = await bid(round, 'over', { loan: '2999000', collateral: '1000.000000001' })
        refused(over.result, over.borrower.address, INVALID)
        const at = await bid(round, 'at', { loan: '2999000', collateral: '1000' })
        accepted(at.result, at.borrower.address)
        // a borrower's cap below T is raised to the new T
        const capped = await bid(round, 'capped', { loan: '1000000', collateral: '1000', maxStake: '1500000' })
        accepted(capped.result, capped.borrower.address)
        expect((await treasury.getLoanRequest(round.until1, capped.borrower.address)).maxStake).toEqual(G(3000000))
        // config 17's factor at 3.0 gives 2,040,000, below the stored maximum, and wins
        setStakeConfig(300000n, 10000000n, 196608n)
        const factorOver = await bid(round, 'factorOver', {
            loan: '2039000',
            collateral: '1000.000000001',
            maxFactor: 196608n,
        })
        refused(factorOver.result, factorOver.borrower.address, INVALID)
        const factorAt = await bid(round, 'factorAt', { loan: '2039000', collateral: '1000', maxFactor: 196608n })
        accepted(factorAt.result, factorAt.borrower.address)
        // and config 17's max_stake below both wins too
        setStakeConfig(300000n, 2500000n, 294912n)
        const capOver = await bid(round, 'capOver', { loan: '2499000', collateral: '1000.000000001' })
        refused(capOver.result, capOver.borrower.address, INVALID)
    })

    it('should never top a loan up past a stored maximum stake at decide', async () => {
        await setPoolFloorRate(rPool)
        const round = await openRound('4000000')
        const loan = await place(round, 'loan', { loan: G(2000000), collateral: G(100000), seatFee: G(50) })
        const run = async (maxStakeLimit: bigint) => {
            const set = await setLimits(governor, 680000n, maxStakeLimit)
            expect(set.transactions).toHaveTransaction({ to: treasury.address, success: true })
            return must((await decide(round, G(3900000))).staked.get(loan.addr))
        }
        const snapshot = blockchain.snapshot()
        const free = await run(0n)
        await blockchain.loadFrom(snapshot)
        const limited = await run(2500000n)
        expect(free.loanAmount + free.accrueAmount + free.stakeAmount).toBeGreaterThan(G(2500000))
        expect(limited.accrueAmount).toBeGreaterThan(0n)
        expect(limited.accrueAmount).toBeLessThan(free.accrueAmount)
        expect(limited.loanAmount + limited.accrueAmount + limited.stakeAmount).toBeLessThanOrEqual(G(2500000))
    })

    it('should lend a bid standing above a lowered maximum stake at its own size, with no top-up', async () => {
        const round = await openRound('4500000')
        const big = await place(round, 'big', { loan: G(2999000), collateral: G(1000), seatFee: G(300) })
        const small = await place(round, 'small', { loan: G(700000), collateral: G(1000), seatFee: G(50) })
        // before the close the governor lowers the maximum under the standing stake of 3,000,000
        const cut = await setLimits(governor, 680000n, 2500000n)
        expect(cut.transactions).toHaveTransaction({ to: treasury.address, success: true })
        const { staked, refunded } = await decide(round, G(4400000))
        const bigLoan = must(staked.get(big.addr))
        expect([bigLoan.loanAmount, bigLoan.accrueAmount]).toEqual([G(2999000), 0n])
        expect(must(staked.get(small.addr)).loanAmount).toEqual(G(700000))
        expect(refunded.size).toEqual(0)
    })

    it('should let the governor undo a range of 7M to 8M with bids standing, which the halter cannot set', async () => {
        const round = await openRound()
        const standing = await bid(round, 'standing', { loan: '700000', collateral: '1000', at: round.B - 1000 })
        accepted(standing.result, standing.borrower.address)
        // the halter has no say over the limits
        const halterSet = await setLimits(halter, 7000000n, 8000000n)
        expect(halterSet.transactions).toHaveTransaction({ to: treasury.address, success: false, exitCode: 103 })
        const wrong = await setLimits(governor, 7000000n, 8000000n)
        expect(wrong.transactions).toHaveTransaction({ to: treasury.address, success: true })
        const refusedBid = await bid(round, 'refused', { loan: '700000', collateral: '1000' })
        refused(refusedBid.result, refusedBid.borrower.address, INSUFFICIENT)
        // one governor message moves both limits down together: the checks compare its new values only
        const undo = await setLimits(governor, 700000n, 3000000n)
        expect(undo.transactions).toHaveTransaction({ to: treasury.address, success: true })
        const state = await treasury.getTreasuryState()
        expect([state.minRequestStake, state.maxStakeLimit]).toEqual([700000n, 3000000n])
        const after = await bid(round, 'after', { loan: '700000', collateral: '1000' })
        accepted(after.result, after.borrower.address)
    })
})
