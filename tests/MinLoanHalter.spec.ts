import { compile } from '@ton/blueprint'
import { Blockchain, SandboxContract, SendMessageResult, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, Message, beginCell, toNano } from '@ton/core'
import {
    bodyOp,
    createNewStakeMsg,
    createVset,
    getElector,
    logTotalFees,
    setConfig,
    storedPoolFloorBits,
    updateFeeConfig,
} from './helper'
import { config, op } from '../wrappers/common'
import {
    ParticipationState,
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Parent } from '../wrappers/Parent'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'

// set_loan_limits: the governor alone sets the minimum loan and the maximum stake (the halter is refused), no change
// lands from the close until the next round starts, and the top 24 bits of the stored auction floors, the old pool
// floor rate, stay as they were (docs/specs/2026-12-16-recovery-retry-and-governance-guards.md, Decision 12; before
// it docs/specs/2026-12-14-close-ends-revisions-and-halter-min-loan.md).
describe('Loan size limits setter', () => {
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

    const INSUFFICIENT = 102 // err::insufficient_funds
    const INVALID = 109 // err::invalid_parameters
    const ACCESS_DENIED = 103 // err::access_denied
    const WINDOW = 113 // err::seat_fee_change_window

    const G = (n: number | string) => toNano(String(n))
    const idOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'))

    function must<V>(value: V | undefined): V {
        if (value === undefined) throw new Error('expected a value')
        return value
    }

    // Writes the old pool floor rate bits into storage, as a treasury of the bd1bec3c code would have set them.
    async function setPoolFloorRate(rate: bigint) {
        const state = await treasury.getTreasuryState()
        state.poolFloorRate = rate
        await rewrite(state, undefined, true)
    }

    // Writes `state` back as the treasury's data (or keeps the data), with its code or `code`, and its balance. The
    // getter's pool floor is the floor from the measured rates now, so the stored bits are kept unless `newBits`.
    async function rewrite(
        state: Awaited<ReturnType<Treasury['getTreasuryState']>> | null,
        code?: Cell,
        newBits = false,
    ) {
        const c = await blockchain.getContract(treasury.address)
        if (c.accountState?.type !== 'active') throw new Error('treasury not active')
        if (state != null && !newBits) state.poolFloorRate = await storedPoolFloorBits(blockchain, treasury.address)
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

    const rPool = 585938n
    const UNKNOWN_OP = 107 // err::invalid_op

    async function setLimits(via: SandboxContract<TreasuryContract>, minLoan: bigint, maxStakeLimit = 0n) {
        return treasury.sendSetLoanLimits(via.getSender(), { value: '1', minLoan, maxStakeLimit })
    }

    function failed(result: SendMessageResult, exitCode: number) {
        expect(result.transactions).toHaveTransaction({
            to: treasury.address,
            success: false,
            exitCode,
        })
    }

    function stored(result: SendMessageResult) {
        expect(result.transactions).toHaveTransaction({
            to: treasury.address,
            success: true,
        })
    }

    // The stored pool floor bits (kept, never read), the minimum loan and the maximum stake.
    async function floors() {
        const s = await treasury.getTreasuryState()
        return [await storedPoolFloorBits(blockchain, treasury.address), s.minRequestStake, s.maxStakeLimit]
    }

    it('should let the governor set both limits, keep the old floor bits, and bind bids to them', async () => {
        await setPoolFloorRate(rPool)
        const round = await openRound()
        const result = await setLimits(governor, 700000n, 3000000n)
        stored(result)
        expect(await floors()).toEqual([rPool, 700000n, 3000000n])
        expect((await treasury.getTreasuryState()).maxStakeLimit).toEqual(3000000n) // index 30, the stored limit
        // the excess goes back to the governor
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: governor.address,
            body: bodyOp(op.gasExcess),
        })
        // the new minimum binds a bid: 699,999 is refused, 700,000 accepted
        const low = await bid(round, 'low', { loan: '699999', collateral: '1000', at: round.B - 1000 })
        refused(low.result, low.borrower.address, INSUFFICIENT)
        const ok = await bid(round, 'ok', { loan: '700000', collateral: '1000' })
        accepted(ok.result, ok.borrower.address)
        // the maximum stake binds loan + collateral: 3,000,000 is accepted, a nanoGRAM more refused
        const over = await bid(round, 'over', { loan: '2996000', collateral: '4000.000000001' })
        refused(over.result, over.borrower.address, INVALID)
        const top = await bid(round, 'top', { loan: '2996000', collateral: '4000' })
        accepted(top.result, top.borrower.address)
    })

    it('should refuse anyone but the governor with 103, the halter included, changing nothing', async () => {
        await setPoolFloorRate(rPool)
        const stranger = await blockchain.treasury('stranger')
        for (const via of [stranger, halter]) {
            for (const [minLoan, maxStakeLimit] of [
                [700000n, 0n],
                [680000n, 3000000n],
                [100000n, 0n],
            ] as const) {
                failed(await setLimits(via, minLoan, maxStakeLimit), ACCESS_DENIED)
                expect(await floors()).toEqual([rPool, 680000n, 0n])
            }
        }
    })

    it('should let the governor set a valid pair, and refuse 0, a low max or ceiling with 109', async () => {
        const via = governor
        await setPoolFloorRate(rPool)
        await openRound() // bids are open and none stands, so every change lands
        stored(await setLimits(via, 500000n, 0n))
        expect(await floors()).toEqual([rPool, 500000n, 0n])
        stored(await setLimits(via, 720000n, 792000n)) // exactly 1.1 times
        expect(await floors()).toEqual([rPool, 720000n, 792000n])
        // both down in one message: the checks compare the new values with each other, never the stored ones
        stored(await setLimits(via, 600000n, 660000n))
        expect(await floors()).toEqual([rPool, 600000n, 660000n])
        for (const [minLoan, maxStakeLimit] of [
            [720000n, 791999n],
            [0n, 0n],
            [0n, 3000000n],
            [750n, 0n],
            [66666n, 0n],
            [66889n, 300000n], // the maximum is the ceiling: 300,000 < 300,001
        ] as const) {
            failed(await setLimits(via, minLoan, maxStakeLimit), INVALID)
            expect(await floors()).toEqual([rPool, 600000n, 660000n])
        }
        // 66,889 * 4.5 = 301,000.5: just enough, and a maximum of 300,001 too
        stored(await setLimits(via, 66889n, 0n))
        expect(await floors()).toEqual([rPool, 66889n, 0n])
        stored(await setLimits(via, 66889n, 300001n))
        expect(await floors()).toEqual([rPool, 66889n, 300001n])
        // the ceiling uses config 17 of that message: with a factor of 3.0, 66,889 gives 200,667
        setStakeConfig(300000n, 10000000n, 196608n)
        failed(await setLimits(via, 66889n, 0n), INVALID)
    })

    it('should refuse set_min_loan as an unknown op (107), from the halter and the governor', async () => {
        await openRound()
        for (const via of [halter, governor]) {
            const result = await via.send({
                to: treasury.address,
                value: toNano('1'),
                body: beginCell().storeUint(op.setMinLoan, 32).storeUint(0, 64).storeUint(700000, 32).endCell(),
            })
            expect(result.transactions).toHaveTransaction({
                from: via.address,
                to: treasury.address,
                body: bodyOp(op.setMinLoan),
                success: false,
                exitCode: UNKNOWN_OP,
            })
            expect(await floors()).toEqual([0n, 680000n, 0n])
        }
    })

    it('should refuse set_auction_floors_v2 as an unknown op (107), from the halter and the governor', async () => {
        await setPoolFloorRate(rPool)
        await openRound()
        for (const via of [halter, governor]) {
            const result = await treasury.sendSetAuctionFloorsV2(via.getSender(), {
                value: '1',
                poolFloorRate: 0n,
                minRequestStake: 700000n,
                maxStakeLimit: 3000000n,
            })
            expect(result.transactions).toHaveTransaction({
                from: via.address,
                to: treasury.address,
                body: bodyOp(op.setAuctionFloorsV2),
                success: false,
                exitCode: UNKNOWN_OP,
            })
            expect(await floors()).toEqual([rPool, 680000n, 0n])
        }
    })

    it('should refuse any limit change with 113 from the close to the round start', async () => {
        await setPoolFloorRate(rPool)
        const round = await openRound()
        await place(round, 'standing', { loan: G(700000), collateral: G(1000) })
        const changes: [string, () => Promise<SendMessageResult>][] = [
            ['governor raises the minimum', () => setLimits(governor, 700000n)],
            ['governor lowers the minimum', () => setLimits(governor, 670000n)],
            ['governor sets a maximum', () => setLimits(governor, 680000n, 3000000n)],
        ]
        const refuseAll = async (label: string) => {
            for (const [name, send] of changes) {
                const result = await send()
                expect(result.transactions).toHaveTransaction({
                    to: treasury.address,
                    success: false,
                    exitCode: WINDOW,
                })
                expect([label, name, await floors()]).toEqual([label, name, [rPool, 680000n, 0n]])
            }
            // the same pair as stored is no change
            stored(await setLimits(governor, 680000n))
        }
        // the close, the time up to participate_since, and between participate_since and decide
        for (const [label, at] of [
            ['at the close', round.B],
            ['between the close and participate_since', round.D - 100],
            ['between participate_since and decide', round.D + 10],
        ] as const) {
            blockchain.now = at
            await refuseAll(label)
        }
        // during decide and after it, until the next round starts: the participation is past open
        const state = await treasury.getTreasuryState()
        must(state.participations.get(round.until1)).state = ParticipationState.Distributing
        await rewrite(state)
        await refuseAll('during decide')
        must(state.participations.get(round.until1)).state = ParticipationState.Staked
        await rewrite(state)
        await refuseAll('after decide')

        // once the next round has started, before its close, each change is accepted
        blockchain.now = Number(round.until1) + 100
        setConfig(blockchain, config.currentValidators, createVset(round.until1, round.until1 + round.electedFor))
        for (const [name, send] of changes) {
            stored(await send())
            // the stored pool floor bits survive each change
            expect([name, (await floors())[0]]).toEqual([name, rPool])
            stored(await setLimits(governor, 680000n))
        }
    })

    it('should refuse the halter every limit change with 103, and let the governor change them', async () => {
        const round = await openRound()
        for (const [minLoan, maxStakeLimit] of [
            [670000n, 0n],
            [690000n, 0n],
            [680000n, 3000000n],
        ] as const) {
            failed(await setLimits(halter, minLoan, maxStakeLimit), ACCESS_DENIED)
        }
        await place(round, 'standing', { loan: G(700000), collateral: G(1000) })
        for (const [minLoan, maxStakeLimit] of [
            [679999n, 0n],
            [300000n, 0n],
            [690000n, 3000000n],
        ] as const) {
            failed(await setLimits(halter, minLoan, maxStakeLimit), ACCESS_DENIED)
        }
        expect(await floors()).toEqual([0n, 680000n, 0n])
        // the governor may raise it, move the maximum, and lower it with a bid standing
        stored(await setLimits(governor, 690000n, 3000000n))
        stored(await setLimits(governor, 690000n))
        expect(await floors()).toEqual([0n, 690000n, 0n])
        stored(await setLimits(governor, 600000n))
        expect(await floors()).toEqual([0n, 600000n, 0n])
    })

    it('should not lend the 51 per million request over the 60 per million one after a refused raise (audit case)', async () => {
        const round = await openRound('2000000')
        // 715,000 is left for the tail after the first request. B1 asks 1,000,000 at 60 per million, B2 asks
        // 700,000 at 51 per million: B1 is lent what is left (715,000), B2 is refused
        const b1 = await place(round, 'b1', { loan: G(1000000), collateral: G(1000), seatFee: G(60) })
        const b2 = await place(round, 'b2', { loan: G(700000), collateral: G(1000), seatFee: G('35.7') })
        const lead = await place(round, 'lead', { loan: G(1000000), collateral: G(1000), seatFee: G(70) })
        blockchain.now = round.B + 60 // after the close
        failed(await setLimits(governor, 720000n), WINDOW)
        failed(await setLimits(halter, 720000n), ACCESS_DENIED)
        expect(await floors()).toEqual([0n, 680000n, 0n])
        const V = G(1715000)
        const { staked, refunded } = await decide(round, V)
        expect(must(staked.get(lead.addr)).loanAmount).toEqual(G(1000000))
        expect(must(staked.get(b1.addr)).loanAmount).toEqual(G(715000))
        expect(staked.has(b2.addr)).toBe(false)
        expect(refunded.has(b2.addr)).toBe(true)
    })

    it('should refuse a bid below a raised minimum and keep a standing request below it, lent whole at decide', async () => {
        const round = await openRound('3000000')
        const standing = await place(round, 'standing', { loan: G(700000), collateral: G(1000), seatFee: G(100) })
        const other = await place(round, 'other', { loan: G(900000), collateral: G(1000), seatFee: G(90) })
        stored(await setLimits(governor, 750000n)) // T = 3,375,000
        // a bid between the old and the new ceiling (3,060,000 and 3,375,000) is accepted
        const high = await bid(round, 'high', { loan: '3200000', collateral: '1000', at: round.B - 1000 })
        accepted(high.result, high.borrower.address)
        // a bid in flight below the new minimum is refused with 102 and bounced, and does not move the close
        const closeBefore = (await treasury.getAuctionClose(round.until1)).close
        const low = await bid(round, 'low', { loan: '749999', collateral: '1000', at: round.B - 100 })
        refused(low.result, low.borrower.address, INSUFFICIENT)
        expect(low.result.transactions).toHaveTransaction({
            from: treasury.address,
            to: low.borrower.address,
            inMessageBounced: true,
        })
        expect((await treasury.getAuctionClose(round.until1)).close).toEqual(closeBefore)
        // the standing request's revision below the new minimum is refused, the request is unchanged
        const before = await treasury.getLoanRequest(round.until1, standing.borrower.address)
        const loanAddress = await treasury.getLoanAddress(standing.borrower.address, round.until1)
        const revision = await treasury.sendRequestLoanV2(standing.borrower.getSender(), {
            value: fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: G(710000),
            seatFee: G(100),
            maxStake: 0n,
            newStakeMsg: await createNewStakeMsg(loanAddress, round.until1),
        })
        refused(revision, standing.borrower.address, INSUFFICIENT)
        expect(await treasury.getLoanRequest(round.until1, standing.borrower.address)).toEqual(before)
        // decide lends the standing request below the minimum whole when it fits
        blockchain.now = round.D + 10
        const { staked } = await decide(round, G(700000) + G(900000))
        expect(must(staked.get(standing.addr)).loanAmount).toEqual(G(700000))
        expect(must(staked.get(other.addr)).loanAmount).toEqual(G(900000))
    })

    it('should size the top-up room of an uncapped loan with the raised ceiling at decide', async () => {
        await setPoolFloorRate(rPool)
        const round = await openRound('4000000')
        const loan = await place(round, 'loan', { loan: G(2000000), collateral: G(100000), seatFee: G(50) })
        const run = async (minLoan: bigint) => {
            stored(await setLimits(governor, minLoan))
            return decide(round, G(3900000))
        }
        const snap = blockchain.snapshot()
        const base = await run(680000n)
        const baseLoan = must(base.staked.get(loan.addr))
        await blockchain.loadFrom(snap)
        const raised = await run(800000n) // T = 3,600,000 instead of 3,060,000
        const raisedLoan = must(raised.staked.get(loan.addr))
        expect(raisedLoan.accrueAmount).toBeGreaterThan(baseLoan.accrueAmount)
        expect(raisedLoan.loanAmount + raisedLoan.accrueAmount + raisedLoan.stakeAmount).toBeLessThanOrEqual(G(3600000))
    })

    function getConfigCell(index: bigint): Cell {
        const dict = Dictionary.loadDirect(Dictionary.Keys.BigInt(32), Dictionary.Values.Cell(), blockchain.config)
        const cell = dict.get(index)
        if (cell == null) throw new Error(`no config ${String(index)}`)
        return cell
    }

    // Config 15: moves participate_since earlier by `delta` seconds.
    function setElectionsEndBefore(delta: bigint) {
        const slice = getConfigCell(config.election).beginParse()
        const electedFor = slice.loadUint(32)
        const startBefore = slice.loadUint(32)
        const endBefore = BigInt(slice.loadUint(32))
        const heldFor = slice.loadUint(32)
        setConfig(
            blockchain,
            config.election,
            beginCell()
                .storeUint(electedFor, 32)
                .storeUint(startBefore, 32)
                .storeUint(endBefore + delta, 32)
                .storeUint(heldFor, 32)
                .endCell(),
        )
    }

    it('After a config 15 change moves participate_since below a stored close, between the two a request is refused with 201 and a raise of the minimum with 113', async () => {
        const round = await openRound('2000000')
        const b1 = await place(round, 'b1', { loan: G(1000000), collateral: G(1000), seatFee: G(60) })
        const b2 = await place(round, 'b2', { loan: G(700000), collateral: G(1000), seatFee: G('35.7') })
        // a lead in the extension zone moves the stored close to B + 300
        blockchain.now = round.B - 600
        const lead = await place(round, 'lead', { loan: G(1000000), collateral: G(1000), seatFee: G(70) })
        const storedClose = Number((await treasury.getParticipation(round.until1)).stakeHeldUntil)
        expect(storedClose).toEqual(round.B + 300)
        // config 15 moves participate_since to 50 s below the stored close
        const newParticipateSince = storedClose - 50
        setElectionsEndBefore(BigInt(round.D - newParticipateSince))
        expect(Number((await treasury.getTimes()).participateSince)).toEqual(newParticipateSince)
        blockchain.now = newParticipateSince + 10
        const floorsBefore = await floors()

        const late = await bid(round, 'late', { loan: '700000', collateral: '1000' })
        refused(late.result, late.borrower.address, 201)

        failed(await setLimits(governor, 720000n), WINDOW)
        expect(await floors()).toEqual(floorsBefore)

        // the minimum is unchanged: the lead takes 1,000,000 and b1 (60 per million) the 715,000 left, ahead of b2
        const { staked, refunded } = await decide(round, G(1715000))
        expect(must(staked.get(lead.addr)).loanAmount).toEqual(G(1000000))
        expect(must(staked.get(b1.addr)).loanAmount).toEqual(G(715000))
        expect(refunded.has(b1.addr)).toBe(false)
        expect(staked.has(b2.addr)).toBe(false)
    })
})
